#!/bin/bash
set -euo pipefail
test "$GITHUB_ACTIONS" = true
trap 'echo "VM check failed at line $LINENO"; exit 1' ERR
verify_host() {
  id cloud-operator && id cloud-service && id 1ma-worker &&
    sudo nft list chain inet company input | grep -F 'policy drop' &&
    systemctl is-active --quiet company
}
if verify_host; then exit 1; fi
bash cloud/provision/fixtures.sh
if ! node cloud/provision/simulation.mjs; then
  sudo journalctl -u 1ma-proxy --no-pager -o cat | grep -E '^Model response [0-9]{3}$' || true
  # The fixture contains private credentials. Only emit fixed labels and counts.
  sudo python3 -I - <<'PY'
from pathlib import Path
import sqlite3

group = Path("/sys/fs/cgroup/system.slice/company.service/workers")
if group.is_dir():
    for name in ("memory.events", "pids.events"):
        print(name, (group / name).read_text())
    print("launch groups", len(list(group.glob("[0-9]*"))))
with sqlite3.connect("file:/var/lib/1ma-proxy/usage.db?mode=ro", uri=True) as db:
    print("model calls", db.execute("select count(*) from usage where purpose='chat'").fetchone()[0])
with sqlite3.connect("file:/var/lib/1ma/data/bb.db?mode=ro", uri=True) as db:
    for label in ("turn/failed", "turn/completed", "turn/started", "error"):
        print(label, db.execute("select count(*) from events where type=?", (label,)).fetchone()[0])
    for flag in ("Permission denied", "not found", "timeout", "Invalid model", "session/prompt",
                 "Worker protocol or launch failed", "exited", "failed to spawn", "EACCES",
                 "compaction", "context length", "out of memory", "provider", "cgroup", "flock"):
        if db.execute("select 1 from events where data like ? limit 1", ("%" + flag + "%",)).fetchone():
            print("event contains", flag)
PY
  exit 1
fi
sudo journalctl -u company -u 1ma-proxy -u ssh --no-pager >"$TMPDIR/journal"
grep -q 'Model response 200$' "$TMPDIR/journal"
if grep -E 'Model response [0-9]{3}$' "$TMPDIR/journal" | grep -v 'Model response 200$'; then exit 1; fi
if sudo grep -qE "E2EfakeTokenMarker|fixture-vendor-never-disclose" "$TMPDIR/journal" /var/log/company-install.log /opt/1ma-control/controller.log; then exit 1; fi
verify_host
sudo nft list chain inet company input | grep -F 'ip saddr 127.0.0.1 tcp dport 22 accept'
sudo sshd -T | grep -x 'allowusers cloud-operator'
test "$(stat -c '%U:%a' /var/lib/1ma)" = cloud-service:700
test "$(stat -c '%U:%G:%a' /opt/1ma-worker/proxy.json)" = root:1ma-channel:640
test -f /etc/apt/apt.conf.d/99-1ma-worker
systemctl is-active --quiet 1ma-proxy
sudo python3 -I - <<'PYTHON'
import json
with open("/etc/1ma-proxy.json") as source, open("/opt/1ma-worker/proxy.json") as target:
    worker = json.load(target)
    assert worker == json.load(source)["worker"]
    assert set(worker) == {"key", "model", "port", "limit"} and len(worker["key"]) == 64
    assert worker["limit"] == {"context": 32768, "output": 8192}
PYTHON
sudo ss -ltnup >"$TMPDIR/listeners"
cat "$TMPDIR/listeners"
# Check all sockets owned by the company service, including its host daemon.
sudo ss -ltnueH | awk -v user="uid:$(id -u cloud-service)" '
  $5 ~ /:(38886|38896|18443)$/ || index($0,user) {
    if ($5 !~ /^(127[.]0[.]0[.]1|\[::1\]):/) bad=1
    if ($5 ~ /:38886$/) server=1
    if ($5 ~ /:38896$/) host=1
    if ($5 ~ /:18443$/) proxy=1
  }
  END {exit bad || !server || !host || !proxy}'
curl -fsS http://127.0.0.1:38886/health >/dev/null
pid=$(systemctl show -p MainPID --value company)
group=/sys/fs/cgroup/system.slice/company.service
test "$(sudo -u cloud-service cat "$group/workers/pids.max")" = 256
test "$(sudo -u cloud-service cat "$group/workers/memory.max")" = 4294967296
# Bound the synthetic workload even if the containment under test regresses.
echo 268435456 | sudo tee "$group/workers/memory.max"
cat > "$TMPDIR/hog" <<'PY'
#!/usr/bin/python3 -I
import json, sys
for line in sys.stdin:
    if json.loads(line)["method"] == "session/prompt":
        blocks = [bytearray(1024 * 1024) for _ in range(320)]
    print('{"id":1,"result":{}}', flush=True)
PY
sudo install -m 750 -g 1ma-worker "$TMPDIR/hog" /opt/1ma-worker/opencode
sudo timeout 60 python3 -I cloud/worker/test/neighbour.py "$group"
sudo -u cloud-service grep -E '^oom_kill [1-9]' "$group/workers/memory.events"
test "$pid" = "$(systemctl show -p MainPID --value company)"
curl -fsS http://127.0.0.1:38886/health >/dev/null
