import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { Controller } from "./controller.mjs";
import { desired } from "../provision/fake.mjs";
import { projectHealth } from "../provision/operations.mjs";
import { run } from "../health/agent.mjs";
import defaults from "../health/config.json" with { type: "json" };
import { DatabaseSync } from "node:sqlite";

function fixture(t) {
  const file = join(mkdtempSync(join(tmpdir(), "watch-")), "test.db");
  const order = {
    company: "lipa",
    requestId: "req-lipa",
    state: "active",
    generation: "g",
    pairCode: "pair 123456",
    username: "name_sentinel",
    hostKey: "pinned",
    vm: 1,
    ip: "127.0.0.1",
  };
  const health = {
    time: 1000,
    overall: "ok",
    lastRepair: null,
    checks: Object.fromEntries(
      ["server", "proxy", "telegram", "disk", "budget", "memory", "backup", "key"].map((k) => [
        k,
        { code: "ok", text: "sentinel" },
      ]),
    ),
  };
  const f = {
    order,
    health,
    now: 1000,
    read: async () => ({ release: desired.release, health }),
    open() {
      const c = new Controller({
        file,
        now: () => f.now * 1000,
        hosting: { find: async () => ({ id: 1, ip: order.ip, status: "running" }) },
        execute: (target, body) => {
          assert.equal(target.hostKey, "pinned");
          if (body.op === "status") return f.read();
          return { ok: true };
        },
      });
      f.c = c;
    },
    restart() {
      f.c.close();
      f.open();
    },
    alerts: async (after = 0) => (await f.c.request({ op: "alerts", after })).alerts,
  };
  f.open();
  f.c.db
    .prepare("insert into orders values(?,?,?)")
    .run(order.requestId, order.company, JSON.stringify(order));
  t.after(() => f.c.close());
  return f;
}
test("a new failure supersedes a stale alert and only a later green sample closes, even across restarts", async (t) => {
  const f = fixture(t);
  f.now = 1180;
  await f.c.watch();
  assert.deepEqual(await f.alerts(), []);
  f.now++;
  await f.c.watch();
  f.restart();
  await f.c.watch();
  f.health.time = 1182;
  f.now = 1182;
  f.health.overall = "red";
  f.health.checks.key.code = "key-refused";
  f.health.lastRepair = { unit: "company.service", time: 1000, fixed: true };
  await f.c.watch();
  const open = { company: "lipa", state: "open", since: 1181, checks: ["health.stale"], id: 1 };
  const second = { ...open, id: 2, since: 1182, checks: ["key.key-refused"] };
  assert.deepEqual(await f.alerts(), [open, second]);
  f.health.overall = "ok";
  f.health.checks.key.code = "ok";
  await f.c.watch();
  assert.deepEqual(await f.alerts(2), []);
  f.health.time = ++f.now;
  await f.c.watch();
  f.restart();
  await f.c.watch();
  assert.deepEqual(await f.alerts(2), [{ ...second, state: "closed", id: 3 }]);
  f.health.time = ++f.now;
  f.health.overall = "red";
  f.health.checks.key.code = "key-refused";
  await f.c.watch();
  assert.deepEqual(await f.alerts(3), [
    { ...open, id: 4, since: f.now, checks: ["key.key-refused"] },
  ]);
});
test("three failed reads count around skips and restarts, the fourth is silent", async (t) => {
  const f = fixture(t);
  f.read = async () => {
    throw Error("sentinel");
  };
  await f.c.watch();
  f.restart();
  const gate = Promise.withResolvers();
  const find = f.c.hosting.find;
  f.c.hosting.find = () => gate.promise;
  const owner = f.c.request({ op: "restart", company: "lipa" });
  await f.c.watch();
  gate.resolve(await find());
  assert.equal((await owner).ok, true);
  f.c.hosting.find = find;
  await f.c.watch();
  assert.deepEqual(await f.alerts(), []);
  await f.c.watch();
  await f.c.watch();
  assert.deepEqual(await f.alerts(), [
    { id: 1, company: "lipa", since: 1000, state: "open", checks: ["health.unavailable"] },
  ]);
});
test("owner operations never wait for the watch; discard even a completed overlap", async (t) => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.read = () => gate.promise;
  const pending = f.c.watch();
  assert.equal((await f.c.request({ company: "lipa", op: "restart" })).ok, true);
  gate.resolve({ release: desired.release, health: { ...f.health, overall: "red" } });
  await pending;
  assert.deepEqual(await f.alerts(), []);
});
test("paused companies are monitored while non-active orders are skipped", async (t) => {
  const f = fixture(t);
  await f.c.request({ company: "lipa", op: "pause" });
  f.restart();
  let reads = 0;
  f.read = () => {
    reads++;
    throw Error();
  };
  for (let i = 0; i < 3; i++) await f.c.watch();
  await f.c.request({ company: "lipa", op: "resume" });
  for (const state of ["off", "stopping", "removing", "restoring", "failed"]) {
    f.c.save({ ...f.order, state });
    await f.c.watch();
  }
  assert.equal(reads, 3);
  assert.deepEqual((await f.alerts())[0].checks, ["health.unavailable"]);
});
for (const state of ["paused", "network"])
  test(state + " pollers never request a restart", async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "health-"));
    const file = (name) => join(directory, name);
    const config = {
      ...defaults,
      directory,
      ledger: file("db"),
      memory: file("memory"),
      proxyConfig: file("config"),
      backup: file("backup"),
    };
    const db = new DatabaseSync(config.ledger);
    t.after(() => db.close());
    db.exec("CREATE TABLE usage(time TEXT,cost INTEGER,outcome TEXT)");
    writeFileSync(config.proxyConfig, JSON.stringify({ policy: desired.policy }));
    writeFileSync(config.memory, "oom_kill 0");
    const restarts = [];
    let server = 503;
    const tick = async (time) => {
      await run(config, time, {
        stat: () => ({ uid: 271, gid: 272, isDirectory: () => true }),
        request: async (url) => new Response("", { status: url.endsWith("health") ? server : 405 }),
        command: (cmd, args) =>
          cmd === process.execPath
            ? JSON.stringify([{ ageSeconds: 601, state }])
            : restarts.push(args),
        disk: () => ({ bavail: 50, blocks: 100 }),
      });
      return JSON.parse(readFileSync(file("status.json")));
    };
    await tick(1);
    await tick(61);
    server = 200;
    writeFileSync(config.backup, "invalid");
    assert.equal((await tick(121)).lastRepair.fixed, false);
    writeFileSync(config.backup, "122");
    const result = await tick(181);
    assert.equal(result.checks.telegram.code, state);
    assert.equal(result.overall, state === "network" ? "red" : "ok");
    assert.equal(result.lastRepair.fixed, false);
    assert.equal(restarts.length, 1);
  });

test("background enrollment cannot starve the minute watch on an unreachable VM", async (t) => {
  const f = fixture(t);
  const gate = Promise.withResolvers();
  f.c.hosting.find = () => gate.promise;
  f.read = async () => {
    throw Error();
  };
  const polling = f.c.remote(f.order, { op: "enrollment" });
  for (let i = 0; i < 3; i++) await f.c.watch();
  gate.resolve(null);
  await polling;
  assert.equal((await f.alerts()).length, 1);
});

for (const reason of ["timeout", "exit", "json", "row"])
  test("Telegram reports only the classified failure: " + reason, async () => {
    const directory = mkdtempSync(join(tmpdir(), "health-"));
    await run({ ...defaults, directory }, 1, {
      stat: () => ({ uid: 271, gid: 272, isDirectory: () => true }),
      request: async (url) => new Response("", { status: url.endsWith("health") ? 200 : 405 }),
      command: () => {
        if (reason === "json") return "sentinel";
        if (reason === "row") return JSON.stringify([{ state: "sentinel", ageSeconds: 0 }]);
        throw Object.assign(Error("sentinel"), {
          code: reason === "timeout" ? "ETIMEDOUT" : "sentinel",
          stderr: "sentinel",
        });
      },
    });
    const text = readFileSync(join(directory, "status.json"), "utf8");
    assert.doesNotMatch(text, /sentinel/);
    const status = JSON.parse(text);
    assert.equal(status.overall, "red");
    assert.deepEqual(status.checks.telegram, { code: "unavailable", reason });
    assert.deepEqual(projectHealth(status).checks.telegram, status.checks.telegram);
    status.checks.telegram.reason = "sentinel";
    assert.deepEqual(projectHealth(status).checks.telegram, { code: "unavailable" });
  });

test("an open budget alert cannot mask a later outage", async (t) => {
  const f = fixture(t);
  f.health.overall = "red";
  f.health.checks.budget.code = "exhausted";
  await f.c.watch();
  f.read = async () => {
    throw Error();
  };
  for (let i = 0; i < 4; i++) await f.c.watch();
  assert.deepEqual(
    (await f.alerts()).map((a) => a.checks),
    [["budget.exhausted"], ["health.unavailable"]],
  );
});
