import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { run } from "../../cloud/health/agent.mjs";
import defaults from "../../cloud/health/config.json" with { type: "json" };

const marker = "sentinel-private";
const now = Date.parse("2026-12-19T12:00:00Z") / 1000;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), marker));
  const config = {
    ...defaults,
    directory,
    ledger: join(directory, "usage.db"),
    proxyConfig: join(directory, "proxy.json"),
    memory: join(directory, "memory.events"),
    backup: join(directory, "last-success"),
  };
  const status = join(directory, "status.json");
  const installed = join(directory, "installed-at");
  writeFileSync(installed, String(now));
  const db = new DatabaseSync(config.ledger);
  t.after(() => db.close());
  db.exec(
    "CREATE TABLE usage(time TEXT, model TEXT, purpose TEXT, input INTEGER, output INTEGER, cost INTEGER, outcome TEXT)",
  );
  const policy = { limit: 330, context: 100, input: 2, output: 3, model: marker };
  writeFileSync(
    config.proxyConfig,
    JSON.stringify({ policy, bot: marker, worker: { key: marker } }),
  );
  const oom = (count) =>
    writeFileSync(config.memory, "oom 9\noom_kill " + count + "\noom_group_kill 4\n" + marker);
  oom(2);
  const restarts = [];
  const vm = {
    server: 200,
    proxy: 405,
    free: 10,
    restarts,
    home: { uid: 271, gid: 272, isDirectory: () => true },
    status,
    installed,
    oom,
    polls: [{ botId: marker, state: "polling", ageSeconds: 30, name: marker, chat: marker }],
    backup: (value) => writeFileSync(config.backup, String(value)),
    vendor(outcome, cost = 0, at = now) {
      db.prepare(
        "INSERT INTO usage(time, model, purpose, cost, outcome) VALUES(?, ?, 'chat', ?, ?)",
      ).run(new Date(at * 1000).toISOString(), marker, cost, outcome);
    },
    async tick(seconds = 0) {
      await run(config, now + seconds, {
        async request(url, options) {
          assert.equal(options.redirect, "error");
          assert.equal(options.method ?? "GET", "GET");
          if (url === config.server + "/health") return new Response(marker, { status: vm.server });
          assert.equal(url, config.proxy + "/");
          return new Response(marker, { status: vm.proxy });
        },
        stat: () => vm.home,
        command(file, args, options) {
          if (file !== "/usr/bin/systemctl") {
            vm.child = { file, args, options };
            if (vm.polls === null) throw Error(marker);
            return JSON.stringify(vm.polls);
          }
          assert.equal(file, "/usr/bin/systemctl");
          assert.deepEqual(args.slice(0, -1), ["--no-block", "restart"]);
          restarts.push(args.at(-1));
          if (vm.failRestart) throw Error(marker);
          return marker;
        },
        disk: () => ({ bavail: vm.free, blocks: 100, extra: marker }),
      });
      const text = readFileSync(status, "utf8");
      assert.ok(!text.includes(marker));
      assert.equal(statSync(status).mode & 0o777, 0o644);
      return JSON.parse(text);
    },
  };
  return vm;
}

test("two consecutive misses trigger a repair confirmed only by the next check", async (t) => {
  const v = fixture(t);
  v.server = 503;
  assert.equal((await v.tick()).overall, "red");
  v.server = 200;
  await v.tick(60);
  v.server = 503;
  await v.tick(120);
  assert.deepEqual(v.restarts, []);
  const failed = await v.tick(180);
  assert.deepEqual(v.restarts, ["company.service"]);
  assert.deepEqual(failed.lastRepair, { unit: "company.service", time: now + 180, fixed: null });
  v.server = 200;
  const recovered = await v.tick(240);
  assert.equal(recovered.overall, "ok");
  assert.deepEqual(recovered.lastRepair, { ...failed.lastRepair, fixed: true });
  assert.equal(recovered.time, now + 240);
});

test("one stalled poll among fresh polls restarts the server only after five minutes", async (t) => {
  const v = fixture(t);
  v.polls.push({ botId: marker + "2", state: "starting", ageSeconds: 300 });
  assert.equal((await v.tick()).overall, "ok");
  v.polls[1].state = "polling";
  v.polls[1].ageSeconds++;
  const stale = await v.tick(60);
  assert.equal(stale.checks.telegram.code, "stale");
  assert.equal(stale.overall, "red");
  assert.deepEqual(v.restarts, ["company.service"]);
  v.polls[1].ageSeconds = 0;
  assert.equal((await v.tick(120)).lastRepair.fixed, true);
});

test("proxy repairs have a rolling cap independent of the server, even on command errors", async (t) => {
  const v = fixture(t);
  v.proxy = 503;
  v.failRestart = true;
  await v.tick();
  await v.tick(60);
  await v.tick(120);
  const fourth = await v.tick(180);
  assert.equal(fourth.overall, "red");
  assert.equal(fourth.checks.proxy.code, "restart-loop");
  assert.deepEqual(v.restarts, Array(3).fill("1ma-proxy.service"));
  v.polls[0].ageSeconds = 310;
  await v.tick(3599);
  assert.equal(v.restarts[3], "company.service");
  v.polls[0].ageSeconds = 0;
  await v.tick(3600);
  assert.equal(v.restarts[4], "1ma-proxy.service");
});

test("a full new reservation must fit in this UTC month, including outstanding costs", async (t) => {
  const v = fixture(t);
  v.vendor("ok", 330, now - 31 * 86400);
  v.vendor("ok", 30);
  assert.equal((await v.tick()).overall, "ok");
  v.vendor("reserved", 300);
  const result = await v.tick(60);
  assert.equal(result.checks.budget.code, "exhausted");
  assert.equal(result.overall, "red");
  assert.deepEqual(v.restarts, []);
});

test("only the latest completed vendor outcome can flag a rejected key", async (t) => {
  const v = fixture(t);
  v.vendor("key-refused");
  v.vendor("reserved", 0);
  const refused = await v.tick();
  assert.equal(refused.overall, "red");
  assert.equal(refused.checks.key.code, "key-refused");
  v.vendor("refused");
  assert.equal((await v.tick(60)).overall, "ok");
  v.vendor("key-refused");
  v.vendor("ok");
  assert.equal((await v.tick(120)).overall, "ok");
  assert.deepEqual(v.restarts, []);
});

test("low available disk is red below ten percent", async (t) => {
  const v = fixture(t);
  assert.equal((await v.tick()).overall, "ok");
  v.free = 9;
  const low = await v.tick(60);
  assert.equal(low.overall, "red");
  assert.equal(low.checks.disk.code, "low");
  assert.deepEqual(v.restarts, []);
});

test("a worker OOM rise is red for one check and preserves the count", async (t) => {
  const v = fixture(t);
  assert.equal((await v.tick()).overall, "ok");
  v.oom(3);
  const rise = await v.tick(60);
  assert.equal(rise.overall, "red");
  assert.deepEqual(rise.checks.memory, { code: "oom-kill", count: 3 });
  assert.equal((await v.tick(120)).overall, "ok");
  v.oom(0);
  assert.equal((await v.tick(180)).overall, "ok");
  assert.deepEqual(v.restarts, []);
});

test("the first backup is overdue only after 36 hours from installation, until a real copy succeeds", async (t) => {
  const v = fixture(t);
  const deadline = 36 * 3600;
  const waiting = await v.tick(deadline);
  assert.equal(waiting.checks.backup.code, "unknown");
  assert.equal(waiting.overall, "ok");
  const overdue = await v.tick(deadline + 1);
  assert.equal(overdue.checks.backup.code, "stale");
  assert.equal(overdue.overall, "red");
  v.backup(now + deadline + 2);
  const recovered = await v.tick(deadline + 3);
  assert.deepEqual(recovered.checks.backup, { code: "ok", ageSeconds: 1 });
  assert.equal(recovered.overall, "ok");
  assert.deepEqual(v.restarts, []);
});

test("invalid installation time cannot keep a missing first backup green", async (t) => {
  const v = fixture(t);
  writeFileSync(v.installed, marker);
  const bad = await v.tick();
  assert.equal(bad.checks.backup.code, "unavailable");
  assert.equal(bad.overall, "red");
});

test("a missing backup marker is unknown, red only beyond 36 hours", async (t) => {
  const v = fixture(t);
  const missing = await v.tick();
  assert.equal(missing.checks.backup.code, "unknown");
  assert.equal(missing.overall, "ok");
  v.backup(now - 36 * 3600);
  assert.equal((await v.tick()).overall, "ok");
  const stale = await v.tick(1);
  assert.equal(stale.overall, "red");
  assert.equal(stale.checks.backup.code, "stale");
  assert.deepEqual(v.restarts, []);
});

test("status replaces the old file and projects only codes and numbers from secret-bearing inputs", async (t) => {
  const v = fixture(t);
  v.vendor("ok");
  const first = await v.tick();
  assert.deepEqual(first.checks.telegram, { code: "ok", count: 1, ageSeconds: 30 });
  const inode = statSync(v.status).ino;
  v.polls = null;
  v.backup(marker);
  const bad = await v.tick(60);
  assert.notEqual(statSync(v.status).ino, inode);
  assert.equal(bad.overall, "red");
  assert.equal(bad.checks.telegram.code, "unavailable");
  assert.equal(bad.checks.backup.code, "unavailable");
  assert.deepEqual(v.restarts, []);
});

test("failed follow-up is recorded once, a later green sample cannot rewrite it", async (t) => {
  const v = fixture(t);
  v.server = 503;
  await v.tick();
  await v.tick(60);
  const next = await v.tick(120);
  assert.equal(next.lastRepair.fixed, false);
  v.server = 200;
  assert.equal((await v.tick(180)).lastRepair.fixed, false);
  assert.deepEqual(v.restarts, ["company.service"]);
});

test("a stopped Telegram token is red without restarting the server", async (t) => {
  const v = fixture(t);
  v.polls[0].state = "stopped";
  const stopped = await v.tick();
  assert.equal(stopped.overall, "red");
  assert.equal(stopped.checks.telegram.code, "stopped");
  assert.deepEqual(v.restarts, []);
});

test("failed polling from startup also becomes stale, and cannot confirm a repair", async (t) => {
  const v = fixture(t);
  v.polls[0].state = "starting";
  v.polls[0].ageSeconds = 301;
  const stale = await v.tick();
  assert.equal(stale.checks.telegram.code, "stale");
  assert.deepEqual(v.restarts, ["company.service"]);
  v.polls[0].ageSeconds = 10;
  assert.equal((await v.tick(60)).lastRepair.fixed, false);
});

test("a proxy recovery cannot hide a concurrent disk issue", async (t) => {
  const v = fixture(t);
  v.proxy = 500;
  const down = await v.tick();
  assert.deepEqual(v.restarts, ["1ma-proxy.service"]);
  assert.equal(down.overall, "red");
  v.proxy = 405;
  v.free = 1;
  const recovered = await v.tick(60);
  assert.equal(recovered.lastRepair.fixed, true);
  assert.equal(recovered.overall, "red");
});

test("the server keeps reporting a restart loop until recovery or a free slot", async (t) => {
  const v = fixture(t);
  v.server = 503;
  await v.tick();
  await v.tick(60);
  await v.tick(120);
  await v.tick(180);
  await v.tick(240);
  await v.tick(300);
  assert.equal((await v.tick(360)).checks.server.code, "restart-loop");
  assert.equal((await v.tick(420)).checks.server.code, "restart-loop");
  assert.deepEqual(v.restarts, Array(3).fill("company.service"));
  v.server = 200;
  assert.equal((await v.tick(480)).overall, "ok");
});

test("private state fields cannot spill into a public repair record", async (t) => {
  const v = fixture(t);
  v.proxy = 503;
  await v.tick();
  const file = join(v.status, "..", "state.json");
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.lastRepair.detail = marker;
  writeFileSync(file, JSON.stringify(state));
  v.proxy = 405;
  assert.deepEqual((await v.tick(60)).lastRepair, {
    unit: "1ma-proxy.service",
    time: now,
    fixed: true,
  });
});

test("the poll reader starts directly as the service home owner", async (t) => {
  const v = fixture(t);
  await v.tick();
  assert.equal(v.child.file, process.execPath);
  assert.equal(v.child.options.uid, v.home.uid);
  assert.equal(v.child.options.gid, v.home.gid);
  assert.equal(v.child.args.length, 1);
  assert.ok(v.child.args[0].endsWith("/polls.mjs"));
});

for (const field of ["uid", "gid", "isDirectory"])
  test("unsafe home " + field + " prevents spawning the reader", async (t) => {
    const v = fixture(t);
    v.home[field] = field === "isDirectory" ? () => false : 0;
    const result = await v.tick();
    assert.equal(result.checks.telegram.code, "unavailable");
    assert.equal(v.child, undefined);
    assert.deepEqual(v.restarts, []);
  });

test("the reader rejects mismatched credentials or extra groups before SDK access", async () => {
  const { verifyReader } = await import("../../cloud/health/polls.mjs");
  const home = { uid: 271, gid: 272 };
  const expected = {
    getuid: () => 271,
    geteuid: () => 271,
    getgid: () => 272,
    getegid: () => 272,
    getgroups: () => [272],
  };
  verifyReader(home, expected);
  for (const field of ["getuid", "geteuid", "getgid", "getegid"])
    assert.throws(() => verifyReader(home, { ...expected, [field]: () => 273 }));
  assert.throws(() => verifyReader(home, { ...expected, getgroups: () => [272, 273] }));
});
