import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { request as httpRequest } from "node:http";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, model } from "../../proxy/server.mjs";
import { Gateway } from "../../proxy/gateway.mjs";
import { provision } from "../../proxy/provision.mjs";

async function run(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port;
  return (path, options = {}) =>
    new Promise((resolve, reject) => {
      const req = httpRequest(url + path, options, (res) => {
        resolve(new Response(res.statusCode === 204 ? null : res, { status: res.statusCode }));
        if (res.statusCode === 204) res.resume();
      });
      req.on("error", reject);
      req.end(options.body);
    });
}
test("setup, model and enrollment listeners are separate and only a tested key survives restart", async (t) => {
  const { config, worker } = provision({
    host: "a".repeat(32) + ".setup.example",
    company: "Lipa",
    bot: "42:fixture",
    policy: {
      provider: "Example",
      endpoint: "https://vendor.example/v1/chat/completions",
      model: "fixture",
      input: 2,
      output: 3,
      context: 100,
      limit: 330,
    },
  });
  const dir = mkdtempSync(join(tmpdir(), "proxy-"));
  const file = join(dir, "vendor");
  const ledger = join(dir, "usage.db");
  const secret = "fixture-vendor-never-disclose";
  let calls = 0;
  const provider = async (_, opts) => {
    calls++;
    if (opts.headers.authorization !== "Bearer " + secret)
      return new Response(opts.headers.authorization, { status: 401 });
    return Response.json({
      choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 12, completion_tokens: 2 },
    });
  };
  const open = () =>
    new Gateway(new DatabaseSync(ledger), config.policy, worker.key, provider, file);
  const gateway = open();
  const sent = [];
  let active = false;
  const { issue, setupPage } = setup(
    config,
    gateway,
    async (host) => {
      assert.equal(host, config.host);
      active = true;
      return () => {
        active = false;
      };
    },
    async (url, options) => {
      assert.equal(url, "https://api.telegram.org/bot42:fixture/sendMessage");
      sent.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    },
  );
  const enroll = await run(t, issue);
  const setupRequest = await run(t, setupPage);
  const request = async (path, body) =>
    setupRequest(path, {
      method: "POST",
      headers: {
        host: config.host,
        origin: "https://" + config.host,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  assert.equal((await request("/issue", {})).status, 404);
  assert.equal((await request("/v1/chat/completions", {})).status, 404);
  const trigger = () =>
    enroll("/issue", { method: "POST", body: JSON.stringify({ user: 42, language: "ru" }) });
  assert.equal((await trigger()).status, 204);
  assert.ok(active);
  assert.equal((await trigger()).status, 400);
  const path = new URL(sent[0].reply_markup.inline_keyboard[0][0].web_app.url).pathname;
  const auth_date = String(Math.floor(Date.now() / 1000));
  const user = JSON.stringify({ id: 42 });
  const token = createHmac("sha256", "WebAppData").update(config.bot).digest();
  const hash = createHmac("sha256", token)
    .update("auth_date=" + auth_date + "\nuser=" + user)
    .digest("hex");
  const data = new URLSearchParams({ auth_date, user, hash }).toString();
  assert.equal((await request(path, { key: secret })).status, 404);
  assert.equal(calls, 0);
  assert.equal((await (await request(path, { data })).json()).company, config.company);
  assert.equal(await (await request(path, { data, key: "fixture-wrong-key" })).text(), "failed");
  assert.equal(gateway.key, undefined);
  const refusal = gateway.db.prepare("SELECT * FROM usage").get();
  assert.equal(refusal.purpose, "setup");
  assert.equal(refusal.outcome, "key-refused");
  assert.equal(refusal.cost, 0);
  assert.ok(active);
  assert.equal(await (await request(path, { data, key: secret })).text(), "saved");
  assert.equal((await request(path, { data, key: secret })).status, 404);
  assert.ok(!active);
  assert.equal(sent.length, 2);
  assert.ok(sent.every((m) => m.chat_id === 42));
  assert.ok(!JSON.stringify(sent).includes(secret));
  const chat = await run(t, model(open()));
  const prompt = { model: worker.model, messages: [{ role: "user", content: "test" }] };
  const ask = () =>
    chat("/v1/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer " + worker.key },
      body: JSON.stringify(prompt),
    });
  assert.equal((await ask()).status, 200);
  assert.equal((await ask()).status, 429);
  assert.equal(calls, 3);
  assert.ok(!readFileSync(ledger).includes(secret));
});
