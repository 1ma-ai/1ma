import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { Controller, operation } from "./controller.mjs";
import { Hetzner, PurchaseRefused } from "../provision/hetzner.mjs";
import { FakeHosting, config, desired, botToken, getMe } from "../provision/fake.mjs";
import { lifetime } from "../setup/links.mjs";

const phone = "+10000000000";
const company = "lipa";
function setup(t) {
  const fake = new FakeHosting();
  const hosting = new Hetzner(config, fake.call.bind(fake));
  const calls = [],
    profiles = [];
  let now = 1000,
    enrolled = false;
  const file = join(tmpdir(), randomUUID());
  const options = {
    file,
    hosting,
    desired,
    now: () => now,
    telegramRequest: getMe,
    register: async () => config.key,
    install: async (_, profile) => profiles.push(profile),
    execute: async (_, body) => {
      calls.push(body);
      switch (body.op) {
        case "connect":
          assert.equal(body.phone, phone);
          return { pairCode: "pair 123456", username: "team_bot" };
        case "enrollment":
          return enrolled
            ? { enrolled: true, user: 42, language: "ru" }
            : { enrolled: false, pairCode: "pair 222222" };
        case "key_link":
          return { ok: true };
        case "status":
          return { release: desired.release };
        default:
          throw Error();
      }
    },
  };
  let controller = new Controller(options);
  t.after(() => controller.close());
  const request = (op, extra = {}) => controller.request({ company, op, ...extra });
  return {
    file,
    fake,
    hosting,
    calls,
    profiles,
    options,
    advance: (ms) => (now += ms),
    enroll: () => (enrolled = true),
    restart() {
      controller.close();
      controller = new Controller(options);
    },
    tick: () => controller.tick(),
    db: () => controller.db,
    codes: () => controller.watcher.alerts(0).flatMap((a) => a.checks),
    add: (token = botToken()) => controller.request({ op: "add_token", token }),
    list: () => controller.request({ op: "list" }),
    create: (id = company) =>
      request("create", { company: id, requestId: "request-" + id, phone, cents: 899 }),
    request,
  };
}
test("a missing token stops before any purchase or provider preparation", async (t) => {
  const s = setup(t);
  assert.equal((await s.create()).reason, "no_token");
  assert.equal(s.fake.calls.length, 0);
});
test("the original company time zone reaches connect after a retry and restart", async (t) => {
  const s = setup(t);
  await s.add();
  const timezone = "America/New_York";
  const order = { requestId: "request-lipa", cents: 899, phone };
  await s.request("create", { ...order, timezone });
  s.restart();
  await s.request("create", { ...order, timezone: "Asia/Tokyo" });
  await s.tick();
  assert.equal(s.fake.servers.length, 1);
  assert.deepEqual(
    s.calls.find((c) => c.op === "connect"),
    { op: "connect", phone, timezone },
  );
});
test("an invalid company time zone never reaches hosting or reserves a token", async (t) => {
  const s = setup(t);
  await s.add();
  for (const timezone of ["Europe/Unknown", "+02:00", "", null, ["UTC"]])
    await assert.rejects(
      s.request("create", { requestId: "request-lipa", cents: 899, phone, timezone }),
    );
  assert.equal(s.fake.calls.length, 0);
  assert.equal((await s.list()).freeTokens, 1);
});
test("getMe, unique bot identity, private storage and projected responses", async (t) => {
  const s = setup(t);
  await assert.rejects(s.add("bad"));
  await assert.rejects(s.add(botToken(99999)));
  const result = await s.add();
  await assert.rejects(s.add());
  await assert.rejects(s.add(botToken() + "B"));
  assert.equal((await s.list()).freeTokens, 1);
  assert.equal(statSync(s.file).mode & 0o777, 0o600);
  const created = await s.create();
  await s.tick();
  const [profile] = s.profiles;
  assert.ok(profile.bot === botToken());
  assert.match(profile.host, /^[a-f0-9]{32}\.setup\.example$/);
  assert.deepEqual(profile.policy, desired.policy);
  assert.ok(!JSON.stringify(profile).includes(phone));
  const visible = JSON.stringify([
    result,
    created,
    await s.list(),
    await s.request("status"),
    s.fake.calls,
    s.db().prepare("select * from audit").all(),
  ]);
  assert.ok(!visible.includes(botToken()) && !visible.includes(phone));
});
test("one token backs only one concurrent purchase and survives restart", async (t) => {
  const s = setup(t);
  await s.add();
  const results = await Promise.all([s.create(), s.create("other")]);
  assert.equal(results.filter((r) => r.reason === "no_token").length, 1);
  assert.equal(s.fake.servers.length, 1);
  s.restart();
  assert.equal((await s.list()).freeTokens, 0);
  assert.equal((await s.create("third")).reason, "no_token");
});
test("provider refusal releases the token atomically with the order", async (t) => {
  const s = setup(t);
  await s.add();
  t.mock.method(s.hosting, "create", async () => {
    throw new PurchaseRefused();
  });
  assert.equal((await s.create()).reason, "provider_refused");
  s.restart();
  assert.equal((await s.list()).freeTokens, 1);
  s.hosting.create.mock.restore();
  assert.equal((await s.create("other")).state, "installing");
});
test("DNS and token survive restore, final removal drops DNS and retires the bot", async (t) => {
  const s = setup(t);
  await s.add();
  await s.create();
  await s.tick();
  const host = s.profiles[0].host;
  assert.equal(s.fake.dns.get(host), "127.0.0.1");
  await s.request("delete");
  await s.tick();
  await s.request("restore");
  await s.tick();
  assert.equal(s.fake.dns.get(host), "127.0.0.1");
  assert.equal((await s.list()).freeTokens, 0);
  await s.request("delete");
  await s.tick();
  s.advance(7 * 86400000);
  await s.tick();
  await s.tick();
  assert.equal(s.fake.dns.size, 0);
  assert.equal((await s.list()).freeTokens, 0);
  await assert.rejects(s.add());
  assert.equal((await s.request("status")).state, "deleted");
});
for (const restart of [false, true])
  test(
    "pairing ends and only the enrolled VM gets temporary HTTPS" +
      (restart ? " across restart" : ""),
    async (t) => {
      const s = setup(t);
      await s.add();
      await s.create();
      await s.tick();
      assert.equal((await s.request("status")).pairCode, "pair 123456");
      assert.equal((await s.request("key_link")).reason, "not_enrolled");
      s.advance(59999);
      await s.tick();
      assert.equal(s.calls.filter((c) => c.op === "enrollment").length, 0);
      s.advance(1);
      await s.tick();
      assert.equal((await s.request("status")).pairCode, "pair 222222");
      assert.equal(s.fake.open.size, 0);
      s.enroll();
      s.advance(60000);
      await s.tick();
      const result = await s.request("status");
      assert.equal(result.pairCode, undefined);
      assert.ok(!("user" in result || "language" in result));
      assert.deepEqual([...s.fake.open], [s.fake.servers[0].id]);
      assert.equal(s.calls.filter((c) => c.op === "key_link").length, 1);
      s.advance(lifetime * 1000 - 1);
      await s.tick();
      assert.equal(s.fake.open.size, 1);
      s.advance(1);
      if (restart) s.restart();
      await s.tick();
      assert.equal(s.fake.open.size, 0);
      assert.equal((await s.request("key_link")).ok, true);
      assert.equal(s.fake.open.size, 1);
      await s.request("delete");
      assert.equal(s.fake.open.size, 0);
    },
  );
test("the public operation rejects private VM operations, malformed phones and credentials", () => {
  for (const args of [
    { op: "connect", phone },
    { op: "enrollment" },
    { op: "create", requestId: "request-lipa", cents: 899, phone: "10000000000" },
    { op: "key_link", user: 123 },
  ])
    assert.throws(() => operation({ company, ...args }));
});
test("a promoted release requires a proper proxy policy and DNS zone", (t) => {
  const { options } = setup(t);
  for (const override of [
    { zone: "bad/name" },
    { zone: "-bad.example" },
    { policy: { ...desired.policy, limit: 0 } },
    { policy: { ...desired.policy, endpoint: "http://vendor.example/v1/chat/completions" } },
    { policy: { ...desired.policy, input: Number.MAX_SAFE_INTEGER } },
    { policy: { ...desired.policy, key: "forbidden" } },
  ])
    assert.throws(
      () => new Controller({ ...options, file: ":memory:", desired: { ...desired, ...override } }),
    );
});
test("an expired window closes even if the VM has gone offline", async (t) => {
  const s = setup(t);
  await s.add();
  await s.create();
  await s.tick();
  s.enroll();
  s.advance(60000);
  await s.tick();
  assert.equal(s.fake.open.size, 1);
  s.fake.servers[0].status = "off";
  s.advance(lifetime * 1000);
  s.restart();
  await s.tick();
  assert.equal(s.fake.open.size, 0);
});
test("a lost firewall acknowledgment is recovered after a restart", async (t) => {
  const s = setup(t);
  await s.add();
  await s.create();
  await s.tick();
  const apply = s.hosting.https.bind(s.hosting);
  t.mock.method(s.hosting, "https", async (order, open) => {
    await apply(order, open);
    if (open) throw Error("SENTINEL");
  });
  s.enroll();
  s.advance(60000);
  await s.tick();
  s.advance(lifetime * 1000);
  s.restart();
  await s.tick();
  assert.equal(s.fake.open.size, 0);
});
test("the VM consumes the protected form locally and enrollment never returns the owner's identity", async () => {
  const { manage } = await import("../provision/vm.mjs");
  const { forced, receipt } = await import("../provision/operations.mjs");
  const { existsSync, readFileSync } = await import("node:fs");
  const file = join(tmpdir(), randomUUID());
  const botId = "bot_1234567890abcdef";
  const ticket = "a".repeat(32);
  const sdk = {
    plugins: {
      callRpc: ({ method, input }) => {
        switch (method) {
          case "bots.v2.list":
            return { bots: [{ id: botId }] };
          case "bots.v2.exportPackage":
            return { id: "team-assistant", version: 2 };
          case "bots.v2.telegramPrepare":
            return { file, ticket };
          case "bots.v2.telegramProvision":
            assert.deepEqual(input, { botId, ticket });
            assert.ok(
              readFileSync(file, "utf8") ===
                "TELEGRAM_BOT_TOKEN='" + botToken() + "'\nTELEGRAM_OWNER_PHONE='" + phone + "'\n",
            );
            return { pairCode: "pair 123456", username: "team_bot" };
          case "bots.v2.telegramOwner":
            return { user: 42, language: "ru" };
          default:
            throw Error();
        }
      },
    },
  };
  const input = forced({ op: "connect", phone });
  assert.equal((await manage(input, sdk, [], botToken())).pairCode, "pair 123456");
  assert.equal(existsSync(file), false);
  const check = forced({ op: "enrollment" });
  assert.deepEqual(await manage(check, sdk), { enrolled: true });
  assert.deepEqual(receipt(check, { enrolled: true, user: 42, language: "ru" }), {
    enrolled: true,
  });
  assert.throws(() => forced({ ...input, token: botToken() }));
  assert.throws(() => forced({ op: "key_link", user: 42 }));
  assert.throws(() => receipt(input, { pairCode: "pair 123456", username: "bad/value" }));
});

test("the first DNS and firewall action must finish before the VM uses the route", async () => {
  const calls = [];
  const h = new Hetzner(config, async (path, body) => {
    calls.push(path);
    if (path.includes("/actions/17")) return { action: { status: "success" } };
    if (path.includes("/rrsets"))
      return body ? { action: { status: "running", id: 17 } } : { rrset: null };
    if (path.startsWith("/firewalls?")) return { firewalls: [] };
    if (path === "/firewalls")
      return {
        firewall: { ...body, id: 9, applied_to: [] },
        actions: [{ status: "running", id: 17 }],
      };
    return { actions: [{ status: "success" }] };
  });
  await h.dns({ generation: "a".repeat(32), zone: desired.zone, ip: "127.0.0.1" }, true);
  await h.https({ vm: 99 }, true);
  assert.ok(calls.includes("/zones/actions/17"));
  assert.ok(calls.includes("/firewalls/actions/17"));
  assert.equal(calls.at(-1), "/firewalls/9/actions/apply_to_resources");
});

test("failed installation alerts once across restarts", async (t) => {
  const s = setup(t);
  s.options.install = async () => {
    throw Error("SENTINEL");
  };
  s.restart();
  await s.add();
  await s.create();
  await s.tick();
  s.restart();
  await s.tick();
  assert.equal((await s.request("status")).state, "failed");
  assert.deepEqual(s.codes(), ["provision.failed"]);
});

test("unconfirmed purchases alert once at fifteen minutes without releasing the reservation", async (t) => {
  const s = setup(t);
  s.fake.loseResponse = true;
  await s.add();
  await s.create();
  s.fake.visible = false;
  s.advance(899999);
  await s.tick();
  assert.deepEqual(s.codes(), []);
  s.restart();
  s.advance(1);
  await s.tick();
  await s.tick();
  assert.deepEqual(s.codes(), ["provision.unconfirmed"]);
  assert.equal((await s.list()).freeTokens, 0);
  s.fake.visible = true;
  await s.tick();
  assert.equal((await s.request("status")).state, "installing");
});

test("three setup failures stop automatic link attempts until key_link", async (t) => {
  const s = setup(t);
  const execute = s.options.execute;
  let attempts = 0;
  s.options.execute = async (order, input) => {
    if (input.op === "key_link" && ++attempts <= 3) throw Error();
    return execute(order, input);
  };
  s.restart();
  await s.add();
  await s.create();
  await s.tick();
  s.enroll();
  for (let n = 0; n < 5; n++) {
    s.advance(60000);
    await s.tick();
    await s.tick();
    s.restart();
  }
  assert.equal(attempts, 3);
  assert.equal(s.fake.open.size, 0);
  assert.deepEqual(s.codes(), ["setup.unavailable"]);
  assert.equal((await s.request("key_link")).ok, true);
  assert.equal(attempts, 4);
});

test("deletion alerts before power-off and exactly once on final removal", async (t) => {
  const s = setup(t);
  await s.add();
  await s.create();
  await s.tick();
  await s.request("delete");
  assert.deepEqual(s.codes(), ["server.deleting"]);
  await s.tick();
  s.advance(7 * 86400000);
  await s.tick();
  s.restart();
  await s.tick();
  assert.deepEqual(s.codes(), ["server.deleting", "server.removing"]);
});

test("the generation-bound connector operation hands a protected form to the bot CLI", async (t) => {
  const { manage } = await import("../provision/vm.mjs");
  const { forced } = await import("../provision/operations.mjs");
  const { existsSync, readFileSync } = await import("node:fs");
  const s = setup(t);
  const botId = "bot_1234567890abcdef",
    ticket = "a".repeat(32);
  const file = join(tmpdir(), botId + "." + ticket + ".env");
  const sdk = { plugins: { callRpc: () => ({ bots: [{ id: botId }] }) } };
  const content = "WEBHOOK_URL='https://sink.example/'\nWEBHOOK_TOKEN='FORM_SENTINEL'\n";
  const input = { op: "connector_add", kind: "webhook", content };
  const commands = [];
  const cli = (args) => {
    commands.push(args);
    if (args[0] === "prepare") return { ticket, file };
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(readFileSync(file, "utf8"), content);
    return { ok: true, other: content };
  };
  const execute = s.options.execute;
  s.options.execute = (order, body) =>
    body.op === "connector_add"
      ? manage(forced(body), sdk, [], undefined, cli)
      : execute(order, body);
  s.restart();
  await s.add();
  await s.create();
  await s.tick();
  const answer = await s.request("connector_add", { kind: input.kind, content });
  assert.equal(answer.ok, true);
  assert.equal(existsSync(file), false);
  assert.deepEqual(commands, [
    ["prepare", botId],
    ["provision", botId, "webhook", ticket],
  ]);
  assert.doesNotMatch(
    JSON.stringify([
      answer,
      await s.request("status"),
      s.db().prepare("select * from audit").all(),
      s.db().prepare("select * from orders").all(),
    ]),
    /FORM_SENTINEL/,
  );
  for (const bad of [
    { kind: "exec" },
    { command: "other" },
    { content: "x".repeat(4097) },
    { content: content + "OTHER='bad'\n" },
  ]) {
    assert.throws(() => operation({ company, ...input, ...bad }));
    assert.throws(() => forced({ ...input, ...bad }));
  }
});
