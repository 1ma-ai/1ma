import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.deepEqual(JSON.parse(opts.body), { model: "fixture", messages: request.messages });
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
