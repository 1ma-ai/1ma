"""Run a real transaction in a disposable tree, with fake units, SDK and restic."""
import json
from pathlib import Path
import runpy
import subprocess
import sys
from unittest.mock import patch

root = Path(sys.argv[1])
node, scenario = sys.argv[2:]
state = root / "var/lib/1ma-backup"
base = root / "opt/company"
backup = runpy.run_path("cloud/backup/backup")
release = runpy.run_path("cloud/provision/release")
transaction = release["transaction"]
current = base / "current"
units = []
checks = []
running = True


def pins(char):
    return dict(release=char*40, serviceDigest=char*64, workerDigest="a"*64)


def location(build):
    return base / "releases" / build["serviceDigest"]


old, new, stale = map(pins, "abc")
for build in (old, new, stale):
    location(build).mkdir(parents=True)
current.symlink_to(location(old))
header = root / "header"
header.write_text(json.dumps(dict(op="update", source=old, target=new)))
(base / "release-check.mjs").write_bytes(Path("cloud/provision/release-check.mjs").read_bytes())
package = base / "node_modules/bb-app"
package.mkdir(parents=True)
(package / "index.js").write_text("""
process.getgroups = () => [];
globalThis.fetch = async () => ({ok:true});
let [first, later] = process.argv.slice(3);
exports.BBSdk = class {
  plugins = {callRpc: async ({method, input}) => {
    if (method === "bots.v2.setIntake") {
      require("node:fs").writeFileSync("intake", String(input.paused));
      return input;
    }
    if (method !== "bots.v2.telegramHealth") throw Error();
    const state = first;
    first = later;
    return [{state}];
  }};
  threads = {list: async () => []};
};
""")


def command(*args, **options):
    global running
    if args[0] == "systemctl":
        units.append(args[1:])
        if "company.service" in args:
            running = args[1] == "start"
        return
    assert args[0] == "setpriv"
    action = args[-1]
    checks.append((current.resolve().name[0], action, options["timeout"]))
    if action == "state":
        status = "stopped" if scenario == "stopped" else "polling"
    elif action == "ready":
        if scenario == "failed-fallback" and current.resolve() == location(new):
            (root.parent / "fail-restore").touch()
            (root / "var/lib/1ma/migrated").touch()
            raise ValueError()
        status = "paused"
    else:
        status = "polling" if scenario in ("retention", "rollback", "failed-rollback") else "network"
    later = "polling" if scenario == "retry" else status
    return subprocess.run([node, base / "release-check.mjs", action, status, later],
                          check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          cwd=current.resolve(), timeout=2 if scenario == "outage" else 6).stdout


def stop(*extra):
    command("systemctl", "stop", "company.service")


paths = root / "opt/1ma-backup/paths.json"
paths.parent.mkdir()
paths.write_text(json.dumps({key: str(root / path.lstrip("/"))
                             for key, path in json.loads(Path("cloud/backup/paths.json").read_text()).items()}))


def local(path):
    if str(path).startswith("/opt/") or str(path).startswith("/etc/"):
        return root / str(path)[1:]
    return Path(path)


backup["stop_writers"] = stop
with patch.dict(transaction.__globals__, BASE=base, CURRENT=current, STATE=state,
                BLOCKED=state / "blocked", PREVIOUS=state / "rollback.json",
                Path=local, run=command, verify=location), patch.object(runpy, "run_path", return_value=backup):
    result = transaction(header)
    if scenario in ("rollback", "failed-rollback"):
        assert result == "updated"
        header.write_text(json.dumps(dict(op="rollback", source=new, target=old)))
        if scenario == "failed-rollback":
            (root.parent / "fail-restore").touch()
        import sqlite3
        ledger = sqlite3.connect(root / "var/lib/1ma-proxy/usage.db")
        ledger.executescript("create table usage(cost integer); insert into usage values(42);")
        ledger.close()
        result = transaction(header)
print(json.dumps(dict(result=result, running=running, units=units, checks=checks)))
