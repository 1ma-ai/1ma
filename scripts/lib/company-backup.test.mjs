import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

const snapshot = "b".repeat(64);
const sentinel = "PRIVATE_SENTINEL";
const service = "var/lib/1ma";
const proxy = "var/lib/1ma-proxy";
const state = "var/lib/1ma-backup";

// Keep the store outside the VM. Even a failed command can echo secrets on both streams.
const restic = `#!/usr/bin/python3 -I
import json, os, shutil, sys
from pathlib import Path
base = Path(__file__).parent
command, *args = sys.argv[1:]
with (base/"calls").open("a") as log:
    print(json.dumps(sys.argv[1:]), file=log)
for key in ["RESTIC_REPOSITORY", "RESTIC_PASSWORD", "AWS_SECRET_ACCESS_KEY"]:
    assert "${sentinel}" in os.environ[key]
    if command != "snapshots": print(os.environ[key])
    print(os.environ[key], file=sys.stderr)
if command == "backup":
    assert args[-1] == "." and Path.cwd().stat().st_mode & 0o777 == 0o700
    (base/"stage").write_text(str(Path.cwd()))
if (base/("fail-" + command)).exists():
    sys.exit(3)
store = base/"store"
if command == "backup":
    shutil.copytree(".", store, symlinks=True, dirs_exist_ok=True)
elif command == "snapshots":
    if args[-1] == "1ma-pre-update":
        print(json.dumps([{"id":"c"*64,"tags":["1ma-pre-update","newer"]},
                          {"id":"${snapshot}","tags":["1ma-pre-update","kept"]}]))
        sys.exit(0)
    if args[-1].startswith("1ma-pre-update,"):
        print(json.dumps([{"id":"${snapshot}"}]))
        sys.exit(0)
    assert args == ["--json", "--tag", "1ma-nightly"]
    print(json.dumps([
        {"id":"${snapshot}", "time":"2026-09-11T00:00:00Z"},
        {"id":"a"*64, "time":"2026-09-10T00:00:00Z"}
    ]))
elif command == "restore":
    assert "--verify" in args
    target = Path(args[args.index("--target")+1])
    shutil.copytree(store, target, symlinks=True, dirs_exist_ok=True)
else:
    assert command in {"forget", "init"}
`;

const systemctl = `#!/usr/bin/python3 -I
import os, sys
from pathlib import Path
assert "RESTIC_PASSWORD" not in os.environ
base = Path(__file__).parent
with (base/"units").open("a") as log:
    print(" ".join(sys.argv[1:]), file=log)
if sys.argv[1] in {"start", "stop", "is-active"}: sys.exit(0)
if sys.argv[1] == "reset-failed":
    unit = base/sys.argv[2]
    assert unit.read_text()=="failed"
    unit.write_text("inactive")
    sys.exit(0)
assert sys.argv[1] == "show"
unit = base/sys.argv[-1]
print(unit.read_text() if unit.exists() else "inactive")
`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "company-backup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "vm");
  const target = join(dir, "fresh");
  const env = join(root, "etc/1ma-backup.env");
  const marker = join(root, state, "last-success");
  for (const name of ["etc", state, proxy, "var/lib/1ma-worker", service + "/data"]) {
    mkdirSync(join(root, name), { recursive: true, mode: 0o700 });
  }
  mkdirSync(target);
  writeFileSync(
    env,
    `RESTIC_REPOSITORY=s3:example.invalid/${sentinel}
RESTIC_PASSWORD=${sentinel}=+#$
AWS_SECRET_ACCESS_KEY=${sentinel}
`,
    { mode: 0o600 },
  );
  writeFileSync(join(dir, "restic"), restic, { mode: 0o700 });
  writeFileSync(join(dir, "systemctl"), systemctl, { mode: 0o700 });
  writeFileSync(join(root, proxy, "vendor"), sentinel, { mode: 0o600 });
  writeFileSync(join(root, service, "data/company-ready"), "configured\n", { mode: 0o640 });
  const calls = () =>
    existsSync(join(dir, "calls"))
      ? readFileSync(join(dir, "calls"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  function run(action, args = [], failure) {
    // Use the ordinary test user's uid and a disposable / instead of root privileges.
    const result = spawnSync(
      "python3",
      [
        "-IB",
        "-c",
        `
import runpy, sys
from pathlib import Path
action, root, *args = sys.argv[1:]
runpy.run_path("cloud/backup/backup")["run"](action, args, Path(root))
`,
        action,
        root,
        ...args,
      ],
      { encoding: "utf8", timeout: 15000, env: { PATH: dir + ":/usr/bin:/bin" } },
    );
    assert.ifError(result.error);
    assert.doesNotMatch(
      result.stdout + result.stderr + JSON.stringify(calls()),
      /PRIVATE_SENTINEL/u,
    );
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, failure ? failure + "\n" : "");
    assert.equal(result.status, failure ? 1 : 0);
  }
  return { dir, root, target, env, marker, calls, run };
}

test("repository initialization records installation time separately from successful copies", (t) => {
  const { root, dir, marker, run } = fixture(t);
  const installed = join(root, state, "installed-at");
  rmSync(join(root, state), { recursive: true });
  writeFileSync(join(dir, "fail-init"), "");
  run("init", [], "init-failed");
  assert.ok(!existsSync(installed));
  rmSync(join(dir, "fail-init"));
  const start = Math.floor(Date.now() / 1000);
  run("init");
  const baseline = Number(readFileSync(installed, "utf8"));
  assert.ok(baseline >= start && baseline <= Date.now() / 1000);
  assert.ok(!existsSync(marker));
  writeFileSync(join(dir, "fail-backup"), "");
  run("backup", [], "backup-failed");
  assert.equal(Number(readFileSync(installed, "utf8")), baseline);
  assert.ok(!existsSync(marker));
});

test("online copies include every committed WAL row during an open write, even without a database suffix", (t) => {
  const { dir, root, target, run, calls } = fixture(t);
  for (const file of [service + "/data/bb.db", proxy + "/usage.db", service + "/data/plugin"]) {
    const db = new DatabaseSync(join(root, file));
    t.after(() => db.close());
    db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE messages(id INTEGER PRIMARY KEY);",
    );
    db.exec(
      "INSERT INTO messages VALUES (1), (2), (3); BEGIN IMMEDIATE; INSERT INTO messages VALUES (4)",
    );
  }
  run("backup");
  run("restore", ["latest", target]);
  for (const file of [service + "/data/bb.db", proxy + "/usage.db", service + "/data/plugin"]) {
    const path = join(target, file);
    for (const suffix of ["-wal", "-shm", "-journal"]) assert.ok(!existsSync(path + suffix));
    const copy = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(copy.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(
        copy
          .prepare("SELECT id FROM messages ORDER BY id")
          .all()
          .map((row) => row.id),
        [1, 2, 3],
      );
    } finally {
      copy.close();
    }
  }
  const [backup, forget] = calls();
  assert.equal(backup[0], "backup");
  assert.ok(backup.includes("--host") && backup.includes("--tag"));
  assert.deepEqual(forget, [
    "forget",
    "--tag",
    "1ma-nightly",
    "--group-by",
    "tags",
    "--keep-daily",
    "14",
    "--prune",
  ]);
  assert.ok(!existsSync(readFileSync(join(dir, "stage"), "utf8")));
});

test("excludes releases, worker payloads, caches, temporary writes and sockets", (t) => {
  const { dir, root, run } = fixture(t);
  for (const name of ["releases", "worker", ".cache", "data/cache", "tmp"]) {
    mkdirSync(join(root, service, name));
    writeFileSync(join(root, service, name, "ignored"), "ignored");
  }
  for (const name of ["vendor.new", "usage.db-journal", "write.tmp"])
    writeFileSync(join(root, proxy, name), "ignored");
  for (const name of ["daily-journal", "cache"]) writeFileSync(join(root, service, name), "keep");
  const socket = spawnSync(
    "python3",
    ["-I", "-c", "import socket; socket.socket(socket.AF_UNIX).bind('live')"],
    { cwd: join(root, proxy) },
  );
  assert.equal(socket.status, 0);
  run("backup");
  assert.deepEqual(readdirSync(join(dir, "store/service"), { recursive: true }).toSorted(), [
    "cache",
    "daily-journal",
    "data",
    "data/company-ready",
  ]);
  assert.deepEqual(readdirSync(join(dir, "store/proxy")), ["vendor"]);
});

test("a failed copy, upload or prune keeps last-success and removes private staging", (t) => {
  const { dir, root, marker, calls, run } = fixture(t);
  writeFileSync(marker, "123\n");
  for (const command of ["backup", "forget"]) {
    const fail = join(dir, "fail-" + command);
    writeFileSync(fail, "");
    run("backup", [], command + "-failed");
    rmSync(fail);
    assert.equal(readFileSync(marker, "utf8"), "123\n");
    assert.ok(!existsSync(readFileSync(join(dir, "stage"), "utf8")));
  }
  assert.deepEqual(
    calls().map((call) => call[0]),
    ["backup", "backup", "forget"],
  );
  const before = Date.now();
  run("backup");
  const time = Number(readFileSync(marker, "utf8"));
  assert.ok(time >= Math.floor(before / 1000) && time <= Date.now() / 1000);
  rmSync(join(root, proxy), { recursive: true });
  run("backup", [], "stage-failed");
  assert.equal(Number(readFileSync(marker, "utf8")), time);
  assert.deepEqual(readdirSync(join(root, state)), ["last-success"]);
});

test("group or world access and symlinked credentials fail before restic", (t) => {
  const { dir, env, run, calls, marker } = fixture(t);
  for (const mode of [0o640, 0o604]) {
    chmodSync(env, mode);
    run("backup", [], "credentials-invalid");
  }
  rmSync(env);
  writeFileSync(join(dir, "other"), "untrusted", { mode: 0o600 });
  symlinkSync(join(dir, "other"), env);
  run("backup", [], "credentials-invalid");
  assert.deepEqual(calls(), []);
  assert.ok(!existsSync(marker));
});

test("restore requires both services stopped and fails closed on uncertain state", (t) => {
  const { dir, target, run, calls } = fixture(t);
  for (const unit of ["company.service", "1ma-proxy.service"]) {
    for (const status of ["active", "activating", "unknown", "failed"]) {
      writeFileSync(join(dir, unit), status);
      run("restore", ["latest", target], "services-not-stopped");
    }
    rmSync(join(dir, unit));
  }
  assert.deepEqual(calls(), []);
  assert.deepEqual(readdirSync(target), []);
});

test("restore pins latest or a selected ID, preserves private files and writes the actual ID only on success", (t) => {
  const { dir, root, target, run, calls } = fixture(t);
  symlinkSync("company-ready", join(root, service, "data/link"));
  run("backup");
  const fail = join(dir, "fail-restore");
  writeFileSync(fail, "");
  run("restore", ["latest", target], "restore-failed");
  assert.ok(!existsSync(join(target, state, "restored-from")));
  rmSync(fail);
  for (const id of ["latest", "a".repeat(8)]) {
    const fresh = join(target, id);
    mkdirSync(fresh);
    run("restore", [id, fresh]);
    for (const parent of ["var", "var/lib"]) {
      assert.equal(lstatSync(join(fresh, parent)).mode & 0o001, 1);
    }
    for (const path of [
      service,
      service + "/data",
      service + "/data/company-ready",
      proxy,
      proxy + "/vendor",
    ]) {
      const source = lstatSync(join(root, path));
      const restored = lstatSync(join(fresh, path));
      for (const field of ["mode", "uid", "gid"]) assert.equal(restored[field], source[field]);
      if (source.isFile())
        assert.deepEqual(readFileSync(join(fresh, path)), readFileSync(join(root, path)));
    }
    assert.equal(readlinkSync(join(fresh, service, "data/link")), "company-ready");
    const marker = JSON.parse(readFileSync(join(fresh, state, "restored-from"), "utf8"));
    assert.equal(marker.snapshot, id === "latest" ? snapshot : "a".repeat(64));
    assert.equal(calls().at(-1)[1], marker.snapshot);
    assert.ok(marker.time > 0 && marker.time <= Date.now() / 1000);
    run("restore", [id, fresh], "target-not-empty");
  }
  assert.ok(
    calls().every((call) => ["backup", "forget", "snapshots", "restore"].includes(call[0])),
  );
  assert.doesNotMatch(readFileSync(join(dir, "units"), "utf8"), /start|stop/iu);
});

test("unknown snapshots and symlinked data roots cannot redirect a restore", (t) => {
  const { dir, target, run, calls } = fixture(t);
  run("backup");
  run("restore", ["cccccccc", target], "snapshot-invalid");
  mkdirSync(join(target, "var/lib"), { recursive: true });
  const elsewhere = join(dir, "elsewhere");
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, join(target, proxy));
  run("restore", ["latest", target], "target-not-empty");
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.ok(!existsSync(join(target, service)));
  assert.ok(!calls().some((call) => call[0] === "restore"));
});

test("restore rejects a partial snapshot even when restic verifies every stored file", (t) => {
  const { dir, target, run } = fixture(t);
  run("backup");
  // An incomplete upload can leave a readable snapshot without some of the source files.
  rmSync(join(dir, "store/proxy/vendor"));
  run("restore", ["latest", target], "restore-failed");
  for (const name of [service, proxy, state + "/restored-from"]) {
    assert.ok(!existsSync(join(target, name)));
  }
});

test("worker files and nested data named cache survive while private worker state is mandatory", (t) => {
  const { root, dir, run } = fixture(t);
  mkdirSync(join(root, service, "data/project/cache"), { recursive: true });
  writeFileSync(join(root, service, "data/project/cache/one"), "1");
  writeFileSync(join(root, "var/lib/1ma-worker/task"), "record");
  run("backup");
  assert.equal(readFileSync(join(dir, "store/worker/task"), "utf8"), "record");
  assert.equal(readFileSync(join(dir, "store/service/data/project/cache/one"), "utf8"), "1");
  rmSync(join(root, "var/lib/1ma-worker"), { recursive: true });
  run("backup", [], "stage-failed");
});

function intake(root) {
  const folder = join(root, service, "data/plugins/1ma-bots");
  mkdirSync(folder, { recursive: true });
  const db = new DatabaseSync(join(folder, "data.db"));
  db.exec(
    "create table company_intake(paused integer); insert into company_intake values(0); create table outward_cards(status text,dirty integer); insert into outward_cards values('pending',0),('sent',0),('pending',0)",
  );
  db.close();
  return folder;
}

test("a failed verification restores live trees, restarts services and allows retry", (t) => {
  const { root, dir, run } = fixture(t);
  intake(root);
  run("backup");
  writeFileSync(join(root, proxy, "vendor"), "new");
  rmSync(join(dir, "store/proxy/vendor"));
  run("recover", ["latest"], "recovery-failed");
  assert.equal(readFileSync(join(root, proxy, "vendor"), "utf8"), "new");
  assert.ok(existsSync(join(root, service)));
  assert.ok(!existsSync(join(root, state, "blocked")));
  assert.ok(!existsSync(join(root, state, "previous")));
  const log = readFileSync(join(dir, "units"), "utf8").trim().split("\n");
  assert.equal(log[0], "stop 1ma-health.timer");
  assert.ok(log.includes("stop company.service 1ma-proxy.service"));
  assert.equal(log.at(-1), "start 1ma-health.timer");
  assert.ok(log.includes("start 1ma-proxy.service company.service"));
  writeFileSync(join(dir, "store/proxy/vendor"), sentinel);
  run("recover", ["latest"]);
  assert.equal(readFileSync(join(root, proxy, "vendor"), "utf8"), sentinel);
});

test("recovery keeps post-snapshot spend including the live WAL", (t) => {
  const { root, run } = fixture(t);
  intake(root);
  const file = join(root, proxy, "usage.db");
  const ledger = new DatabaseSync(file);
  t.after(() => ledger.close());
  ledger.exec("PRAGMA journal_mode=WAL; CREATE TABLE usage(time TEXT, cost INTEGER)");
  const spend = ledger.prepare("INSERT INTO usage VALUES(?, ?)");
  const now = new Date().toISOString();
  spend.run(now, 10);
  run("backup");
  spend.run(now, 42);
  run("recover", ["latest"]);
  const live = new DatabaseSync(file, { readOnly: true });
  t.after(() => live.close());
  assert.equal(
    live.prepare("SELECT sum(cost) AS total FROM usage WHERE time >= ?").get(now.slice(0, 7)).total,
    52,
  );
  assert.equal(live.prepare("SELECT count(*) AS n FROM usage WHERE cost = 42").get().n, 1);
});

test("failed restic restore returns to live data and a retry succeeds", (t) => {
  const { root, dir, run } = fixture(t);
  intake(root);
  run("backup");
  writeFileSync(join(root, proxy, "vendor"), "new");
  writeFileSync(join(dir, "fail-restore"), "");
  run("recover", ["latest"], "recovery-failed");
  assert.equal(readFileSync(join(root, proxy, "vendor"), "utf8"), "new");
  assert.ok(!existsSync(join(root, state, "blocked")));
  assert.match(readFileSync(join(dir, "units"), "utf8"), /start 1ma-proxy.service company.service/);
  rmSync(join(dir, "fail-restore"));
  run("recover", ["latest"]);
  assert.equal(readFileSync(join(root, proxy, "vendor"), "utf8"), sentinel);
});

test("retry into empty roots keeps migrated candidate data private", (t) => {
  const { root, dir, run } = fixture(t);
  intake(root);
  run("backup");
  const saved = join(root, state, "previous");
  mkdirSync(saved);
  writeFileSync(join(root, state, "blocked"), "1");
  writeFileSync(join(root, proxy, "vendor"), "candidate");
  for (const [tree, path] of Object.entries({ service, proxy, worker: "var/lib/1ma-worker" }))
    renameSync(join(root, path), join(saved, tree));
  mkdirSync(join(root, service));
  writeFileSync(join(dir, "fail-restore"), "");
  run("recover", ["latest"], "recovery-failed");
  assert.ok(existsSync(join(root, state, "blocked")));
  assert.ok(!existsSync(join(root, proxy)));
  rmSync(join(dir, "fail-restore"));
  run("recover", ["latest"]);
  assert.equal(readFileSync(join(saved, "proxy/vendor"), "utf8"), "candidate");
  assert.equal(readFileSync(join(root, proxy, "vendor"), "utf8"), sentinel);
  assert.ok(!existsSync(join(root, state, "blocked")));
});

test("before the first service start a restored database is held and all pending actions have expired", (t) => {
  const { root, dir, run } = fixture(t);
  const folder = intake(root);
  run("backup");
  writeFileSync(join(dir, "company.service"), "failed");
  run("recover", ["latest"]);
  assert.equal(readFileSync(join(dir, "company.service"), "utf8"), "inactive");
  const copy = new DatabaseSync(join(folder, "data.db"), { readOnly: true });
  assert.equal(copy.prepare("select * from company_intake").get().paused, 1);
  assert.deepEqual(
    copy
      .prepare("select * from outward_cards")
      .all()
      .map((row) => [row.status, row.dirty]),
    [
      ["expired", 1],
      ["sent", 0],
      ["expired", 1],
    ],
  );
  copy.close();
  assert.ok(!existsSync(join(root, state, "previous")));
  assert.ok(!existsSync(join(root, state, "blocked")));
  assert.match(readFileSync(join(dir, "units"), "utf8"), /start 1ma-proxy.service company.service/);
});

test("SFTP errors cannot echo a password and listing discards names and paths", (t) => {
  const { root, dir, env, calls } = fixture(t);
  const credential = "SFTP_CREDENTIAL_SENTINEL";
  writeFileSync(
    env,
    "RESTIC_REPOSITORY=sftp:fixture:repo\nRESTIC_PASSWORD=RESTIC_SENTINEL\nSFTP_PASSWORD=" +
      credential +
      "\n",
  );
  writeFileSync(
    join(dir, "restic"),
    `#!/usr/bin/python3 -I
import os,json,sys
assert os.environ["SSH_ASKPASS_REQUIRE"]=="force"
assert "StrictHostKeyChecking=yes" in str(sys.argv)
assert "SFTP_PASSWORD" not in os.environ
assert "SENTINEL" not in str(sys.argv)
print("SFTP_CREDENTIAL_SENTINEL",os.environ["RESTIC_PASSWORD"],file=sys.stderr)
print(json.dumps([{"id":"${snapshot}","time":"2026-09-11T00:00:00Z","paths":["private"],"hostname":"secret"}]))
`,
  );
  const out = spawnSync(
    "python3",
    [
      "-IB",
      "-c",
      'import sys,runpy,pathlib;runpy.run_path("cloud/backup/backup")["run"]("snapshots",[],pathlib.Path(sys.argv[1]))',
      root,
    ],
    { encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin" } },
  );
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.stderr, "");
  assert.deepEqual(JSON.parse(out.stdout), [
    { id: snapshot, time: Date.parse("2026-09-11T00:00:00Z") / 1000 },
  ]);
  assert.doesNotMatch(JSON.stringify(calls()), /SENTINEL/);
});

test("the worker can stage a live SQLite database without traversing the root-only backup tree", (t) => {
  const { root } = fixture(t);
  const worker = join(root, "var/lib/1ma-worker");
  const original = new DatabaseSync(join(worker, "session.db"));
  t.after(() => original.close());
  original.exec(
    "PRAGMA journal_mode=WAL; CREATE TABLE sessions(id INTEGER); INSERT INTO sessions VALUES(4)",
  );
  const result = spawnSync(
    "python3",
    [
      "-IB",
      "-c",
      `
import os, pwd, runpy, subprocess, sys
from pathlib import Path
from unittest.mock import patch
stage = runpy.run_path("cloud/backup/backup")["stage_worker"]
owners = {"entries":0, "users":set(), "groups":set()}
source, state = map(Path, sys.argv[1:])
run = subprocess.run
def unprivileged(command, *, user, group, extra_groups, **options):
    # Reproduce the worker's lack of search permission on the parent even
    # when the test user owns both trees. The child can still enter its cwd.
    options["preexec_fn"] = lambda: state.chmod(0)
    try:
        return run(command, **options)
    finally:
        state.chmod(0o700)
with patch.object(pwd, "getpwnam", return_value=pwd.getpwuid(os.getuid())), patch.object(subprocess, "run", unprivileged):
    stage(source,state,owners)
assert owners["entries"] == 2
`,
      worker,
      join(root, state),
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const copy = new DatabaseSync(join(root, state, "worker/session.db"), { readOnly: true });
  t.after(() => copy.close());
  assert.equal(copy.prepare("select id from sessions").get().id, 4);
});

test("worker publication never crosses the backup service's StateDirectory mount", (t) => {
  const { root, dir } = fixture(t);
  writeFileSync(join(root, "var/lib/1ma-worker/task"), "retained");
  const result = spawnSync(
    "python3",
    [
      "-IB",
      "-c",
      `
import errno, os, pwd, runpy, subprocess, sys
from pathlib import Path
from unittest.mock import patch
script = runpy.run_path("cloud/backup/backup")
root = Path(sys.argv[1])
state = root / script["STATE"]
env = script["credentials"](root / "etc/1ma-backup.env")
rename, run = Path.rename, subprocess.run
def mounted(source, target):
    if source.is_relative_to(state) != target.is_relative_to(state):
        raise OSError(errno.EXDEV, "cross-device rename")
    return rename(source, target)
def child(command, *, user=None, group=None, extra_groups=None, **options):
    return run(command, **options)
with patch.object(pwd, "getpwnam", return_value=pwd.getpwuid(os.getuid())), \
        patch.object(os, "geteuid", return_value=0), patch.object(subprocess, "run", child), \
        patch.object(Path, "rename", mounted):
    script["backup"](env, {"worker":root/"var/lib/1ma-worker"}, state)
`,
      root,
    ],
    { encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin" } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(dir, "store/worker/task"), "utf8"), "retained");
});

test("the matched snapshot requires stopped writers, is uniquely tagged and never counts as a nightly copy", (t) => {
  const { root, dir, marker, calls } = fixture(t);
  const checkpoint = () =>
    spawnSync(
      "python3",
      [
        "-IB",
        "-c",
        `
import runpy,sys
from pathlib import Path
b=runpy.run_path("cloud/backup/backup")
root=Path(sys.argv[1])
env=b["credentials"](root/"etc/1ma-backup.env")
print(b["checkpoint"](env,{"service":root/"var/lib/1ma","proxy":root/"var/lib/1ma-proxy","worker":root/"var/lib/1ma-worker"},root/b["STATE"]))
`,
        root,
      ],
      { encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin" } },
    );
  writeFileSync(join(dir, "company.service"), "active");
  assert.equal(checkpoint().stderr.trim(), "services-not-stopped");
  assert.deepEqual(calls(), []);
  writeFileSync(join(dir, "company.service"), "inactive");
  const result = checkpoint();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), snapshot);
  const [copy, list] = calls();
  assert.equal(calls().length, 2);
  const tag = copy[copy.indexOf("--tag") + 1];
  assert.match(tag, /^1ma-pre-update,[a-f0-9]{32}$/);
  assert.deepEqual(list, ["snapshots", "--json", "--tag", tag]);
  assert.ok(!existsSync(marker));
});

test("failed candidate startup can be fenced for restore without accepting an active writer", (t) => {
  const { root, dir } = fixture(t);
  const stop = (unitState) => {
    writeFileSync(join(dir, "company.service"), unitState);
    return spawnSync(
      "python3",
      [
        "-IB",
        "-c",
        `
import runpy,sys
from pathlib import Path
from unittest.mock import patch
backup=runpy.run_path("cloud/backup/backup")
release=runpy.run_path("cloud/provision/release")
stop=release["stop"]
run=release["run"]
base=Path(sys.argv[1])
def command(*args,**kw):
    return run(*args, cwd=base, **kw)
with patch.dict(stop.__globals__, run=command, BLOCKED=base/"blocked"):
    stop(backup)
`,
        root,
      ],
      { encoding: "utf8", env: { PATH: dir + ":/usr/bin:/bin" } },
    );
  };
  const failed = stop("failed");
  assert.equal(failed.status, 0, failed.stderr);
  assert.ok(existsSync(join(root, "blocked")));
  assert.equal(readFileSync(join(dir, "company.service"), "utf8"), "inactive");
  const active = stop("active");
  assert.equal(active.stderr.trim(), "services-not-stopped");
  assert.equal(readFileSync(join(dir, "company.service"), "utf8"), "active");
});

function applyFixture(t, scenario) {
  const { root, dir, calls, run } = fixture(t);
  intake(root);
  const processResult = spawnSync(
    "python3",
    ["-IB", "cloud/provision/release_test.py", root, process.execPath, scenario],
    { encoding: "utf8", timeout: 15000, env: { PATH: dir + ":/usr/bin:/bin" } },
  );
  assert.equal(processResult.status, 0, processResult.stderr);
  const base = join(root, "opt/company");
  const builds = readdirSync(join(base, "releases")).sort();
  const current = readlinkSync(join(base, "current")).split("/").at(-1);
  return { ...JSON.parse(processResult.stdout), root, builds, current, calls: calls(), dir, run };
}

test("a stopped Telegram bot refuses an update before pausing or stopping anything", (t) => {
  const run = applyFixture(t, "stopped");
  assert.equal(run.result, "telegram_unavailable");
  assert.deepEqual(run.units, []);
  assert.deepEqual(
    run.checks.map(([, action]) => action),
    ["state"],
  );
  assert.deepEqual(run.calls, []);
  assert.equal(run.current, "a".repeat(64));
});

test("persistent Telegram outage rejects the candidate but leaves the old server running with intake resumed", (t) => {
  const run = applyFixture(t, "outage");
  assert.equal(run.result, "update_failed");
  assert.equal(run.running, true);
  assert.equal(run.current, "a".repeat(64));
  assert.ok(!existsSync(join(run.root, state, "blocked")));
  assert.ok(!existsSync(join(run.root, state, "previous")));
  assert.ok(run.calls.some(([op]) => op === "restore"));
  assert.equal(readFileSync(join(run.root, "opt/company/current/intake"), "utf8"), "false");
  assert.deepEqual(run.units.at(-1), ["start", "1ma-health.timer"]);
});

test("candidate waits through a Telegram network retry and keeps a bounded deadline", (t) => {
  const run = applyFixture(t, "retry");
  assert.equal(run.result, "updated");
  const timeout = run.checks.find(([, action]) => action === "resume")[2];
  assert.ok(timeout > 150 && timeout <= 200);
});

test("successful update keeps only current and rollback builds", (t) => {
  const run = applyFixture(t, "retention");
  assert.equal(run.result, "updated");
  assert.equal(run.current, "b".repeat(64));
  assert.deepEqual(run.builds, ["a".repeat(64), "b".repeat(64)]);
  const saved = JSON.parse(readFileSync(join(run.root, state, "rollback.json")));
  assert.equal(saved.source.serviceDigest, "a".repeat(64));
});

test("checkpoint cleanup retains the exact rollback snapshot even with a newer orphan", (t) => {
  const run = applyFixture(t, "retention");
  const saved = JSON.parse(readFileSync(join(run.root, state, "rollback.json")));
  assert.equal(saved.snapshot, snapshot);
  assert.deepEqual(
    run.calls.filter(([op]) => op === "forget"),
    [["forget", "c".repeat(64)]],
  );
});

test("rollback keeps spend recorded after the matching checkpoint", (t) => {
  const result = applyFixture(t, "rollback");
  assert.equal(result.result, "rolled_back");
  const ledger = new DatabaseSync(join(result.root, proxy, "usage.db"), { readOnly: true });
  t.after(() => ledger.close());
  assert.equal(ledger.prepare("select sum(cost) as total from usage").get().total, 42);
});

test("rollback restore failure before publication restarts the live release", (t) => {
  const result = applyFixture(t, "failed-rollback");
  assert.equal(result.result, "rollback_failed");
  assert.equal(result.running, true);
  assert.equal(result.current, "b".repeat(64));
  assert.ok(existsSync(join(result.root, proxy, "usage.db")));
  assert.ok(!existsSync(join(result.root, state, "blocked")));
});

test("failed update fallback fences candidate data and allows a nightly recovery on the old release", (t) => {
  const result = applyFixture(t, "failed-fallback");
  assert.equal(result.result, "recovery_failed");
  assert.equal(result.running, false);
  assert.equal(result.current, "a".repeat(64));
  assert.ok(existsSync(join(result.root, state, "blocked")));
  rmSync(join(result.dir, "fail-restore"));
  result.run("recover", ["latest"]);
  assert.ok(existsSync(join(result.root, state, "previous/service/migrated")));
  assert.ok(!existsSync(join(result.root, service, "migrated")));
});

test("failed hold after publication stays fenced, even on a retry", (t) => {
  const { root, dir, run } = fixture(t);
  run("backup");
  writeFileSync(join(root, proxy, "vendor"), "new");
  run("recover", ["latest"], "recovery-failed");
  run("recover", ["latest"], "recovery-failed");
  assert.equal(readFileSync(join(root, state, "previous/proxy/vendor"), "utf8"), "new");
  assert.equal(readFileSync(join(root, proxy, "vendor"), "utf8"), sentinel);
  assert.ok(existsSync(join(root, state, "blocked")));
  assert.doesNotMatch(readFileSync(join(dir, "units"), "utf8"), /start 1ma-proxy.service/);
});

for (const available of [true, false]) {
  test(
    "backup installation waits for storage and " + (available ? "recovers" : "fails closed"),
    () => {
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-c",
          `
import runpy, subprocess, sys
from unittest.mock import patch, mock_open
available = sys.argv[1] == "true"
attempts = []
def init(cmd, **kwargs):
    assert cmd == ["/opt/1ma-backup/backup", "init"]
    attempts.append(kwargs.get("timeout"))
    if len(attempts) < 3 or not available:
        raise subprocess.CalledProcessError(1, cmd)
with patch("pathlib.Path.open", mock_open()), patch("subprocess.run", init), patch("time.sleep") as sleep:
    try:
        runpy.run_path("cloud/backup/install")
    except SystemExit as error:
        assert not available and str(error) == "backup-install-failed"
    else:
        assert available and len(attempts) == 3
    assert len(attempts) >= 3 and sleep.call_count == len(attempts) - 1
    pauses = sum(call.args[0] for call in sleep.call_args_list)
    assert 0 < pauses and pauses + sum(attempts) < 600
    assert available or pauses >= 120
`,
          String(available),
        ],
        {
          encoding: "utf8",
          input: JSON.stringify({
            backup: {
              username: "u123-sub1",
              server: "u123-sub1.your-storagebox.de",
              hostKey: "ssh-ed25519 " + "A".repeat(68),
              password: "a".repeat(48) + "Aa1!",
              resticPassword: "b".repeat(64),
            },
          }),
        },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
    },
  );
}
