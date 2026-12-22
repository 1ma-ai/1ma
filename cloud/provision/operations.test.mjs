import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { Controller, operation } from "../controller/controller.mjs";
import { FakeHosting, config, desired, seed } from "./fake.mjs";
import { Hetzner } from "./hetzner.mjs";

const company = "lipa";
const health = {
  time: 23,
  overall: "ok",
  checks: Object.fromEntries(
    ["server", "proxy", "key", "budget", "telegram", "disk", "memory", "backup"].map((k) => [
      k,
      { code: "ok", message: "MESSAGE_SENTINEL" },
    ]),
  ),
  lastRepair: { unit: "company.service", time: 19, fixed: true, name: "NAME_SENTINEL" },
  key: "KEY_SENTINEL",
};
function setup(t, execute) {
  const fake = new FakeHosting();
  const controller = new Controller({
    file: ":memory:",
    desired,
    hosting: new Hetzner(config, fake.call.bind(fake)),
    register: async (o) => (o.company === company ? config.key : config.key.replaceAll("A", "B")),
    install: async () => {},
    execute: (order, body) =>
      body.op === "connect"
        ? { pairCode: "pair 999999", username: "team_bot" }
        : execute(order, body),
  });
  seed(controller);
  t.after(() => controller.close());
  const request = (op, extra = {}) => controller.request({ company, op, ...extra });
  async function create(id = company) {
    await request("create", {
      company: id,
      requestId: "order-" + id,
      cents: 899,
      phone: "+10000000000",
    });
    await controller.tick();
    assert.equal(controller.get(id).state, "active");
  }
  return { request, create, controller, fake };
}
test("typed fleet operations reject unknown fields on both sides, including managed overrides", async () => {
  const bodies = [
    { op: "exec" },
    { op: "restart", unit: "other" },
    { op: "change_responsible", phone: "bad" },
    { op: "change_responsible", phone: "+10000000000", timezone: "UTC" },
    { op: "access", port: 80 },
    { op: "diagnostics", lines: 51 },
    { op: "pause", paused: false },
    { op: "restore_settings", settings: {}, template: "v1" },
  ];
  for (const input of bodies) assert.throws(() => operation({ ...input, company }));
  assert.equal(operation({ op: "restart", company }).op, "restart");
  const { forced } = await import("./operations.mjs");
  for (const body of [
    ...bodies.slice(0, -1),
    { op: "connect", phone: "+10000000000", timezone: "Europe/Unknown" },
    { op: "restore_settings", settings: { shell: true }, template: "v1" },
  ])
    assert.throws(() => forced(body));
  assert.deepEqual(forced({ op: "pause" }), { op: "pause" });
});
test("VM only emits bounded health fields and classified journal entries", async () => {
  const { readHealth, diagnostics } = await import("./vm.mjs");
  const path = join(tmpdir(), "status.json");
  assert.equal(readHealth(path), "unknown");
  writeFileSync(path, JSON.stringify(health));
  assert.equal(readHealth(path).time, 23);
  assert.doesNotMatch(JSON.stringify(readHealth(path)), /SENTINEL/);
  for (const value of [
    "{",
    " ".repeat(20000) + JSON.stringify(health),
    JSON.stringify({ ...health, overall: "TOKEN_SENTINEL" }),
  ]) {
    writeFileSync(path, value);
    assert.equal(readHealth(path), "unknown");
  }
  const report = diagnostics(1, (cmd) =>
    cmd === "systemctl"
      ? "ActiveState=active\nNRestarts=3\n"
      : JSON.stringify({
          _SYSTEMD_UNIT: "company.service",
          PRIORITY: "3",
          MESSAGE: "TOKEN_SENTINEL",
          SYSLOG_IDENTIFIER: "NAME_SENTINEL",
        }),
  );
  assert.equal(report.units[0].restarts, 3);
  assert.deepEqual(report.errors, [{ unit: "company.service", code: "error" }]);
  assert.doesNotMatch(JSON.stringify(report), /SENTINEL/);
});
test("controller binds the host and generation, bounds results, audits once even on refusal", async (t) => {
  const seen = [];
  const { controller, create, request, fake } = setup(t, async (order, body) => {
    seen.push({ order, body });
    if (body.op === "restart") throw Error("TOKEN_SENTINEL");
    if (body.op === "status") return { release: desired.release, health, token: "TOKEN_SENTINEL" };
    if (body.op === "diagnostics")
      return {
        units: [{ unit: "company.service", state: "active", restarts: 0, name: "NAME_SENTINEL" }],
        errors: [{ unit: "company.service", code: "error", text: "MESSAGE_SENTINEL" }],
      };
    if (body.op === "change_responsible") return { pairCode: "pair 123456" };
    if (body.op === "restore_settings") return { changed: ["template"] };
    return { ok: true };
  });
  await create();
  await create("other");
  const result = await request("status");
  assert.equal(result.release, desired.release);
  assert.equal(result.vm, "running");
  assert.equal(result.health.overall, "ok");
  const logs = await request("diagnostics", { lines: 1 });
  assert.equal(logs.errors.length, 1);
  assert.doesNotMatch(JSON.stringify([result, logs]), /SENTINEL/);
  for (const op of ["pause", "resume"]) assert.equal((await request(op)).ok, true);
  assert.deepEqual((await request("restore_settings")).changed, ["template"]);
  assert.equal(
    (await request("change_responsible", { phone: "+10000000000" })).pairCode,
    "pair 123456",
  );
  assert.equal((await request("restart")).reason, "unavailable");
  await assert.rejects(request("exec_SENTINEL"));
  fake.servers[0].labels.generation = "unknown";
  assert.equal((await request("pause")).reason, "unavailable");
  assert.equal((await request("status")).vm, "unknown");
  assert.equal(seen.length, 7);
  for (const { order } of seen) assert.equal(order.hostKey, config.key);
  assert.equal(seen[4].body.template, "v1");
  const audit = controller.db.prepare("select * from audit").all();
  assert.equal(audit.length, 12);
  assert.deepEqual(Object.keys(audit[0]).sort(), ["actor", "at", "company", "op", "result"]);
  assert.doesNotMatch(JSON.stringify(audit), /SENTINEL|123456|10000000000/);
  assert.equal(audit.at(-1).result, "unavailable");
});
test("SSH uses only the target pin and identity, never an address from arguments", async () => {
  const { pinned } = await import("./transport.mjs");
  const target = { ip: "127.0.0.1", hostKey: config.key, generation: "a".repeat(32) };
  await pinned("identity-a", target, async (args) => {
    const file = args.find((a) => a.startsWith("UserKnownHostsFile=")).split("=")[1];
    assert.equal(readFileSync(file, "utf8"), target.ip + " " + config.key + "\n");
    assert.ok(args.includes("StrictHostKeyChecking=yes"));
    assert.ok(args.includes("GlobalKnownHostsFile=/dev/null"));
    assert.ok(args.includes("identity-a"));
    assert.ok(args.includes("cloud-operator@" + target.ip));
  });
  await assert.rejects(
    pinned("identity-a", { ...target, hostKey: config.key + "\nsecond" }, () => assert.fail()),
  );
});
test("forward conveys no sign-in, closes live sockets and refuses a public endpoint", async (t) => {
  const { forward } = await import("./transport.mjs");
  let status = 401;
  const service = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(status);
    res.end();
  });
  service.listen(0, "127.0.0.1");
  await once(service, "listening");
  t.after(() => service.close());
  const open = () =>
    forward((socket) => {
      const dest = connect(service.address().port, "127.0.0.1");
      socket.pipe(dest).pipe(socket);
      socket.on("close", () => dest.destroy());
    });
  const session = await open();
  t.after(() => session.close());
  const response = await fetch("http://127.0.0.1:" + session.port + "/api/v1/threads");
  assert.equal(response.status, 401);
  const live = connect(session.port, "127.0.0.1");
  await once(live, "connect");
  const closed = once(live, "close");
  session.close();
  await closed;
  status = 200;
  await assert.rejects(open());
});
test("managed restore applies only pinned values and detects actual changes", async () => {
  const { manage } = await import("./vm.mjs");
  const settings = {
    "1ma-bots": { chainLetters: 2, pauseRoutines: true },
    "1ma-auto-updates": { plugins: true },
    "provider-acp": {},
  };
  let version = null;
  const timezone = "America/New_York";
  const sdk = {
    plugins: {
      getSettings: ({ pluginId }) => ({ values: settings[pluginId] }),
      updateSettings: ({ pluginId, values }) => Object.assign(settings[pluginId], values),
      callRpc: ({ method, input }) => {
        if (method === "bots.v2.list") return { bots: version ? [{ id: "fixture" }] : [] };
        if (method === "bots.v2.exportPackage") return { id: "team-assistant", version, timezone };
        assert.equal(method, "bots.v2.importPackage");
        if (version === 1) assert.deepEqual(input, { package: "team-assistant", timezone });
        version = 2;
        return { version, conflicts: [] };
      },
    },
  };
  const input = { op: "restore_settings", settings: { chainLetters: 4 }, template: "v1" };
  assert.deepEqual((await manage(input, sdk, [])).changed, [
    "1ma-auto-updates",
    "provider-acp",
    "1ma-bots",
    "template",
  ]);
  assert.equal(settings["1ma-bots"].pauseRoutines, true);
  const { forced } = await import("./operations.mjs");
  const current = forced({ ...input, template: "v2" });
  assert.deepEqual(await manage(current, sdk, []), { changed: [] });
  version = 1;
  assert.deepEqual(await manage(input, sdk, []), { changed: ["template"] });
  version = 3;
  await assert.rejects(manage(current, sdk, []));
  version = 2;
  assert.deepEqual(await manage(input, sdk, []), { changed: [] });
});
test("connect imports the new company's time zone alongside the bundled template", async () => {
  const { manage } = await import("./vm.mjs");
  const file = join(tmpdir(), "connect.env");
  let installed;
  const sdk = {
    hosts: { list: () => [{ id: "host", status: "connected" }] },
    projects: {
      list: () => [{ id: "team", sources: [{ hostId: "host", path: "/var/lib/1ma/team" }] }],
    },
    plugins: {
      callRpc: ({ method, input }) => {
        if (method === "bots.v2.list") return { bots: installed ? [{ id: "fixture" }] : [] };
        if (method === "bots.v2.importPackage") {
          installed = input;
          return { version: 2, conflicts: [] };
        }
        if (method === "bots.v2.telegramPrepare") return { file, ticket: "fixture" };
        assert.equal(method, "bots.v2.telegramProvision");
        return { pairCode: "pair 123456" };
      },
    },
  };
  const timezone = "America/New_York";
  await manage(
    { op: "connect", phone: "+10000000000", timezone },
    sdk,
    [],
    "12345678:" + "a".repeat(32),
  );
  assert.equal(installed.package, "team-assistant");
  assert.equal(installed.timezone, timezone);
  assert.equal(installed.newChat.projectId, "team");
});
test("connect upgrades the previous company template before handing over the token", async () => {
  const { manage } = await import("./vm.mjs");
  const file = join(tmpdir(), "upgrade.env");
  const calls = [];
  const sdk = {
    plugins: {
      callRpc: ({ method, input }) => {
        calls.push(method);
        if (method === "bots.v2.list") return { bots: [{ id: "fixture" }] };
        if (method === "bots.v2.exportPackage") return { id: "team-assistant", version: 1 };
        if (method === "bots.v2.importPackage") {
          assert.deepEqual(input, { package: "team-assistant" });
          return { botId: "fixture", version: 2, conflicts: [] };
        }
        if (method === "bots.v2.telegramPrepare") return { file, ticket: "fixture" };
        assert.equal(method, "bots.v2.telegramProvision");
        return { pairCode: "pair 123456" };
      },
    },
  };
  await manage({ op: "connect", phone: "+10000000000" }, sdk, [], "12345678:" + "a".repeat(32));
  assert.ok(calls.includes("bots.v2.importPackage"));
  assert.ok(calls.indexOf("bots.v2.importPackage") < calls.indexOf("bots.v2.telegramPrepare"));
});
test("phone handoff uses only the plugin's protected ticket and fresh form format", async () => {
  const { manage } = await import("./vm.mjs");
  const file = join(tmpdir(), "phone.env");
  const botId = "bot_1234567890abcdef";
  const ticket = "a".repeat(32);
  const sdk = {
    plugins: {
      callRpc({ method, input }) {
        if (method === "bots.v2.list") return { bots: [{ id: botId }] };
        if (method === "bots.v2.telegramPrepare") return { ticket, file };
        assert.equal(method, "bots.v2.telegramReenroll");
        assert.deepEqual(input, { botId, ticket });
        assert.equal(readFileSync(file, "utf8"), "TELEGRAM_OWNER_PHONE='+10000000000'\n");
        return { pairCode: "pair 123456" };
      },
    },
  };
  assert.deepEqual(await manage({ op: "change_responsible", phone: "+10000000000" }, sdk), {
    pairCode: "pair 123456",
  });
  assert.equal(existsSync(file), false);
});
test("access is closed on replacement and shutdown, and calls share one audit trail", async (t) => {
  let closed = 0;
  const { controller, create, request } = setup(t, () => ({ ok: true }));
  controller.access = async () => ({ port: 12345, expiresAt: 56789, close: () => closed++ });
  await create();
  await controller.request({ op: "list" });
  assert.equal((await request("access")).port, 12345);
  assert.equal((await request("access")).expiresAt, 56789);
  assert.equal(closed, 1);
  await request("delete");
  assert.equal(closed, 2);
  await request("restore");
  assert.deepEqual(
    controller.db
      .prepare("select op from audit order by rowid")
      .all()
      .map((row) => row.op),
    ["create", "list", "access", "access", "delete", "restore"],
  );
});
test("the provider bootstrap key is excluded from per-company forced commands", async () => {
  const fake = new FakeHosting();
  const key = config.key.replaceAll("A", "B");
  const hosting = new Hetzner({ ...config, operatorKey: () => key }, fake.call.bind(fake));
  const order = { ...desired, generation: "b".repeat(32) };
  await hosting.create(order, await hosting.prepare(order));
  const init = fake.calls.at(-1).body.user_data;
  assert.ok(init.includes('restrict,command="/opt/company/operator" ' + key));
  assert.ok(!init.includes(config.key));
});

test("backup, list and recovery keep only a fixed receipt or full IDs and times and exclude concurrent work", async (t) => {
  const id = "a".repeat(64),
    time = 1700000000;
  const { promise, resolve } = Promise.withResolvers();
  const { request, create, controller } = setup(t, (_, body) => {
    if (body.op === "backup_now") return promise;
    if (body.op === "snapshots")
      return { snapshots: [{ id, time, paths: ["SENTINEL"] }], secret: "SENTINEL" };
    if (body.op === "recover_data") return { ok: true, secret: "SENTINEL" };
    throw Error();
  });
  await create();
  const copy = request("backup_now");
  assert.equal((await request("recover_data")).reason, "busy");
  resolve({ ok: true, password: "SENTINEL" });
  assert.equal((await copy).ok, true);
  const list = await request("snapshots");
  assert.deepEqual(list.snapshots, [{ id, time }]);
  for (const snapshot of ["latest", id]) {
    const result = await request("recover_data", { snapshot });
    assert.equal(result.ok, true);
    assert.equal(controller.get(company).paused, true);
    assert.doesNotMatch(JSON.stringify([list, result, await copy]), /SENTINEL/);
  }
  assert.throws(() => operation({ company, op: "recover_data", snapshot: "../path" }));
  assert.throws(() => operation({ company, op: "snapshots", path: "other" }));
});

test("a failed data recovery projects a fixed outcome", async (t) => {
  const { request, create, controller } = setup(t, () => ({
    reason: "recovery_failed",
    error: "CREDENTIAL_SENTINEL",
  }));
  await create();
  assert.equal((await request("recover_data")).reason, "recovery_failed");
  assert.doesNotMatch(
    JSON.stringify(controller.db.prepare("select * from audit").all()),
    /SENTINEL/,
  );
});

async function fleetFixture(t) {
  const { create, controller } = setup(t, () => {
    throw Error();
  });
  controller.canary = "pilot";
  for (const id of ["amber", "pilot", "later", "paused"]) await create(id);
  controller.save({ ...controller.get("paused"), paused: true });
  controller.save({ ...controller.get("later"), state: "off" });
  controller.desired = { ...desired, release: "c".repeat(40), serviceDigest: "d".repeat(64) };
  return controller;
}

test("rollout starts with the configured canary and visits only active companies in series, preserving pause", async (t) => {
  const c = await fleetFixture(t);
  const calls = [];
  let active = 0,
    peak = 0;
  c.apply = async (order, target, op) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    calls.push(order.company);
    assert.equal(op, "update");
    assert.equal(target.release, c.desired.release);
    return { result: "updated" };
  };
  const names = ["pilot", "amber", "paused"];
  assert.deepEqual(
    (await c.request({ op: "rollout" })).results,
    names.map((company) => ({ company, result: "updated" })),
  );
  assert.deepEqual(calls, names);
  assert.equal(peak, 1);
  assert.equal(c.get("paused").paused, true);
  assert.equal(c.get("pilot").previous.release, desired.release);
});

test("rollout skips companies already on the pinned build and stops at the first rejection", async (t) => {
  const c = await fleetFixture(t);
  c.save({ ...c.get("pilot"), ...c.desired });
  let closed = false;
  c.sessions.set(c.get("pilot").generation, {
    close() {
      closed = true;
    },
  });
  const calls = [];
  c.apply = async (order) => {
    calls.push(order.company);
    return { reason: "release_invalid" };
  };
  const answer = await c.request({ op: "rollout" });
  assert.deepEqual(answer.results, [
    { company: "pilot", result: "skipped" },
    { company: "amber", result: "release_invalid" },
  ]);
  assert.deepEqual(calls, ["amber"]);
  assert.equal(closed, false);
  assert.equal(c.get("amber").release, desired.release);
});

test("a missing or failed canary never updates another company", async (t) => {
  const c = await fleetFixture(t);
  const calls = [];
  c.apply = async (order) => {
    calls.push(order.company);
    return { reason: "update_failed" };
  };
  c.canary = "later";
  assert.equal((await c.request({ op: "rollout" })).reason, "canary_unavailable");
  c.canary = "pilot";
  assert.deepEqual((await c.request({ op: "rollout" })).results, [
    { company: "pilot", result: "update_failed" },
  ]);
  assert.deepEqual(calls, ["pilot"]);
});

test("rollback can only use the last successful update and returns the restored company paused", async (t) => {
  const c = await fleetFixture(t);
  for (const op of ["update", "rollback", "rollout"])
    for (const key of ["release", "url", "digest"])
      assert.throws(() =>
        operation({ op, ...(op === "rollout" ? {} : { company: "pilot" }), [key]: "x" }),
      );
  const owner = (op) => c.request({ company: "pilot", op });
  const gate = Promise.withResolvers();
  c.apply = async (_order, target, op) => {
    if (op === "update") return gate.promise;
    assert.equal(target.release, desired.release);
    return { result: "rolled_back" };
  };
  assert.equal((await owner("rollback")).reason, "no_previous");
  const updating = owner("update");
  assert.equal((await owner("rollback")).reason, "busy");
  gate.resolve({ result: "updated" });
  assert.equal((await updating).result, "updated");
  assert.equal((await owner("rollback")).result, "rolled_back");
  assert.equal(c.get("pilot").release, desired.release);
  assert.equal(c.get("pilot").paused, true);
  assert.equal((await owner("rollback")).reason, "no_previous");
});

test("startup prunes obsolete promotions but keeps configured, active, powered-off and rollback builds", async (t) => {
  const c = await fleetFixture(t);
  const { mkdirSync, chmodSync, mkdtempSync, readdirSync, rmSync } = await import("node:fs");
  const store = mkdtempSync(join(tmpdir(), "promoted-"));
  t.after(() => {
    for (const name of readdirSync(store)) chmodSync(join(store, name), 0o700);
    rmSync(store, { recursive: true, force: true });
  });
  for (const name of ["a", "b", "c", "d", "e", "f"]) {
    const release = name.repeat(40);
    const folder = join(store, release);
    mkdirSync(folder);
    writeFileSync(join(folder, "promotion.json"), JSON.stringify({ ...desired, release }));
    chmodSync(folder, 0o500);
  }
  c.save({
    ...c.get("later"),
    release: "a".repeat(40),
    previous: { ...desired, release: "d".repeat(40) },
  });
  c.save({ ...c.get("paused"), state: "deleted", release: "e".repeat(40) });
  mkdirSync(join(store, ".promote-staging"));
  c.pruneReleases(store);
  assert.deepEqual(readdirSync(store).sort(), [
    ".promote-staging",
    ...["a", "b", "c", "d"].map((n) => n.repeat(40)),
  ]);
});
