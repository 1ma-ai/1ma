import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { model } from "../server.mjs";
import { provision } from "../provision.mjs";
import { Gateway } from "../gateway.mjs";

const vendor = "fixture-vendor-never-disclose";
const worker = "fixture-worker-key";
const request = {
  model: "company",
  messages: [{ role: "user", content: "private prompt" }],
  stream: true,
};
const policy = {
  endpoint: "https://vendor.example/v1/chat/completions",
  model: "fixture",
  context: 100,
  input: 2,
  output: 3,
  limit: 330,
};
const usage = { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 };
const response = {
  choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
  usage,
};
function setup(send = async () => Response.json(response), file) {
  const db = new DatabaseSync(":memory:");
  const upstream = mock.fn(send);
  const gateway = new Gateway(db, policy, worker, upstream, file);
  gateway.save(vendor);
  const call = (body = request, auth = "Bearer " + worker, url = "/v1/chat/completions") =>
    gateway.chat(url, auth, body);
  return { call, db, gateway, upstream };
}
test("reserve the worst case before dispatch, reconcile and refuse before spending", async () => {
  const { db, call, upstream } = setup();
  const first = call();
  assert.equal((await call()).status, 429);
  const reply = await first;
  assert.equal(reply.status, 200);
  assert.match(reply.body, /hello/u);
  assert.match(reply.body, /data: \[DONE\]/u);
  assert.equal((await call()).status, 200);
  assert.equal((await call()).status, 429);
  assert.equal(upstream.mock.callCount(), 2);
  const rows = db.prepare("select * from usage").all();
  for (const row of rows) {
    assert.ok(row.time);
    assert.equal(row.model, policy.model);
    assert.equal(row.outcome, "ok");
    assert.equal(row.input, 12);
    assert.equal(row.output, 2);
    assert.equal(row.cost, 30);
  }
  assert.ok(!JSON.stringify(rows).includes(vendor));
  assert.ok(!JSON.stringify(rows).includes("private prompt"));
});
test("reject other routes, models and credentials and strip routing and billing options", async () => {
  const { call, upstream } = setup();
  for (const result of [
    await call(request, "Bearer wrong"),
    await call(request, undefined, "/v1/models"),
    await call({ ...request, model: "other" }),
  ])
    assert.ok(result.status >= 400);
  assert.equal(upstream.mock.callCount(), 0);
  await call({
    ...request,
    n: 20,
    provider: "other",
    service_tier: "priority",
    tools: [{ type: "web_search" }],
  });
  assert.equal(upstream.mock.callCount(), 0);
  await call({ ...request, n: 20, provider: "other", service_tier: "priority" });
  const [url, opts] = upstream.mock.calls[0].arguments;
  assert.equal(url, policy.endpoint);
  assert.equal(opts.redirect, "manual");
  assert.equal(opts.headers.authorization, "Bearer " + vendor);
  assert.deepEqual(JSON.parse(opts.body), {
    model: "fixture",
    messages: request.messages,
    max_tokens: 50,
  });
});
test("setup rejects an invalid key and records only the refusal", async () => {
  const { gateway, db } = setup(async () => new Response(vendor, { status: 401 }));
  assert.equal(await gateway.verify(vendor), false);
  assert.equal(db.prepare("select outcome from usage").get().outcome, "key-refused");
});
for (const status of [307, 401, 402, 403, 429, 503])
  test(`vendor HTTP ${status} releases the reservation without exposing the reply`, async () => {
    const { call, db, upstream } = setup();
    upstream.mock.mockImplementationOnce(async () =>
      Response.json({ error: vendor }, { status, headers: { location: "https://other.example/" } }),
    );
    assert.deepEqual(await call(), { status: 502 });
    const row = db.prepare("select * from usage").get();
    assert.equal(row.outcome, status === 401 || status === 403 ? "key-refused" : "refused");
    assert.equal(row.cost, 0);
    assert.equal(row.input, null);
    assert.equal(row.output, null);
    assert.equal((await call()).status, 200);
    assert.equal(upstream.mock.callCount(), 2);
  });
test("ambiguous charges survive restart and upstream failures cannot echo credentials", async () => {
  await Promise.all(
    [
      async () => {
        throw Error(vendor);
      },
      async () => Response.json({ error: vendor }, { status: 504 }),
      async () => Response.json({ error: vendor }, { status: 524 }),
      async () => Response.json({ ...response, padding: "x".repeat(4 * 1024 * 1024) }),
      async () => Response.json({ ...response, usage: null }),
      async () =>
        Response.json({
          ...response,
          choices: [{ message: { content: vendor }, finish_reason: "stop" }],
        }),
    ].map(async (send) => {
      const file = join(mkdtempSync(join(tmpdir(), "credential-")), "key");
      const { db, call, upstream } = setup(send, file);
      const result = await call();
      assert.ok(result.status >= 400);
      assert.ok(!JSON.stringify(result).includes(vendor));
      const row = db.prepare("select * from usage").get();
      assert.equal(row.outcome, "unknown");
      assert.equal(row.cost, policy.context * policy.output);
      const next = new Gateway(db, policy, worker, upstream, file);
      assert.equal(
        (await next.chat("/v1/chat/completions", "Bearer " + worker, request)).status,
        429,
      );
      assert.equal(upstream.mock.callCount(), 1);
    }),
  );
});

test("failed, incomplete or malformed success replies cannot pass the setup probe", async () => {
  await Promise.all(
    [
      { choices: [{ message: {} }], usage },
      {
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: { ...usage, total_tokens: 999 },
      },
      { ...response, error: { message: "denied" } },
    ].map(async (invalid) => {
      const { gateway, upstream } = setup(async () => Response.json(invalid));
      assert.equal(await gateway.verify(vendor), false);
      assert.equal(upstream.mock.callCount(), 1);
    }),
  );
});

test("UTC rollover does not release reservations in the current month", async () => {
  const { db, call } = setup();
  db.prepare(
    "INSERT INTO usage (time,model,purpose,cost,outcome) VALUES(?, 'fixture','chat',300,'reserved')",
  ).run("2000-12-31T23:59:59.999Z");
  assert.equal((await call()).status, 200);
  db.prepare(
    "INSERT INTO usage (time,model,purpose,cost,outcome) VALUES(?, 'fixture','chat',1,'reserved')",
  ).run(new Date().toISOString());
  assert.equal((await call()).status, 429);
});

test("a 95-second completion settles once before the worker deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deadline = t.mock.method(AbortSignal, "timeout", (ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const { call, db, gateway } = setup(
    (_, { signal }) =>
      new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
        setTimeout(() => resolve(Response.json(response)), 95000);
      }),
  );
  const pending = call();
  t.mock.timers.tick(95000);
  assert.equal((await pending).status, 200);
  assert.deepEqual(
    db
      .prepare("select outcome from usage")
      .all()
      .map((row) => row.outcome),
    ["ok"],
  );
  const [timeout] = deadline.mock.calls[0].arguments;
  assert.ok(timeout < 300000 && model(gateway).timeout > timeout);
});

test("worker limits and vendor requests use the same output cap, independent of price", async () => {
  const { worker: config } = provision({
    host: "a".repeat(32) + ".setup.example",
    company: "Fixture",
    bot: "42:fixture",
    policy: { ...policy, provider: "Example", context: 32768 },
  });
  assert.deepEqual(config.limit, { context: 32768, output: 8192 });
  const { call, upstream } = setup();
  await call({ ...request, max_tokens: 32000 });
  await call({ ...request, max_tokens: 4 });
  assert.deepEqual(
    upstream.mock.calls.map(({ arguments: [, opts] }) => JSON.parse(opts.body).max_tokens),
    [50, 4],
  );
});

test("the ledger waits for a concurrent health read to finish", async (t) => {
  const file = join(mkdtempSync(join(tmpdir(), "ledger-")), "usage.db");
  const db = new DatabaseSync(file);
  t.after(() => db.close());
  const gateway = new Gateway(db, policy, worker, async () => Response.json(response));
  gateway.save(vendor);
  const reader = new Worker(
    `
    const {parentPort,workerData} = require("node:worker_threads");
    const db = new (require("node:sqlite").DatabaseSync)(workerData, {readOnly: true});
    db.exec("BEGIN; SELECT sum(cost) FROM usage");
    parentPort.postMessage("locked");
    parentPort.once("message", () => setTimeout(() => db.close(), 80));
  `,
    { eval: true, workerData: file },
  );
  t.after(() => reader.terminate());
  await once(reader, "message");
  reader.postMessage("release");
  assert.equal(
    (await gateway.chat("/v1/chat/completions", "Bearer " + worker, request)).status,
    200,
  );
  assert.equal(db.prepare("select outcome from usage").get().outcome, "ok");
});

test("replace media with text in a resumed conversation while refusing malformed parts", async () => {
  const { call, upstream } = setup();
  const text = { type: "text", text: "caption" };
  const image = { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQID" } };
  const pdf = {
    type: "file",
    file: { filename: "a.pdf", file_data: "data:application/pdf;base64,BAUG" },
  };
  const prompt = (...parts) =>
    call({
      ...request,
      messages: [
        { role: "user", content: [text, ...parts] },
        { role: "assistant", content: "received" },
        { role: "user", content: "follow-up" },
      ],
    });
  const invalid = [
    null,
    { type: "image_url" },
    { type: "image_url", image_url: { url: 42 } },
    { type: "image_url", image_url: { url: "invalid" } },
    { type: "file", file: { filename: "a.pdf", file_data: "invalid" } },
    { type: "file", file: { filename: "a.pdf" } },
    { type: "audio" },
    { type: "text", text: 42 },
  ];
  const results = await Promise.all(invalid.map((part) => prompt(part)));
  assert.ok(results.every((result) => result.status === 400));
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal((await prompt(image, pdf)).status, 200);
  const { messages } = JSON.parse(upstream.mock.calls[0].arguments[1].body);
  assert.deepEqual(messages[0].content, [
    text,
    { type: "text", text: "[This assistant cannot view the attached image.]" },
    { type: "text", text: "[Use pdftotext to read the attached PDF.]" },
  ]);
  assert.equal(messages[2].content, "follow-up");
});
