"""Run two synthetic ACP agents inside the delegated company unit in Actions."""
import json
from pathlib import Path
import subprocess
import sys
import time
from contextlib import ExitStack

group = Path(sys.argv[1])
workers = group / "workers"


def launch(name):
    proc = subprocess.Popen([
        "bash", "-ec", 'echo $$ > "$1/server/cgroup.procs"; shift; exec "$@"', "test", group,
        "setpriv", "--reuid=cloud-service", "--regid=cloud-service", "--init-groups",
        "env", "-i", "PATH=/usr/bin:/bin", "BB_THREAD_ID=thr_" + name,
        "/opt/1ma-worker/launcher.py", "acp",
    ], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    stack.callback(proc.terminate)
    ask(proc, "initialize")
    assert json.loads(proc.stdout.readline())["id"] == 1
    return proc


def ask(proc, method):
    params = {"protocolVersion": 1} if method == "initialize" else {"prompt": [{"type": "text", "text": "hog"}]}
    print(json.dumps({"id": 1, "method": method, "params": params}),
          file=proc.stdin, flush=True)


with ExitStack() as stack:
    idle = launch("idle")
    hog = launch("hog")
    child = workers / str(hog.pid)
    assert (child / "memory.max").read_text().strip() == "max"
    assert (child / "memory.oom.group").read_text().strip() == "1"
    assert int((child / "pids.max").read_text()) == 128
    assert int((workers / "memory.max").read_text()) == 256 * 1024**2
    ask(hog, "session/prompt")
    assert hog.wait(timeout=20) != 0
    assert idle.poll() is None, "idle neighbour was killed"
    ask(idle, "initialize")
    assert json.loads(idle.stdout.readline())["id"] == 1
    assert (workers / str(idle.pid)).is_dir()
    events = dict(line.split() for line in (child / "memory.events").read_text().splitlines())
    assert int(events["oom_kill"]) > 0
    while "populated 1" in (child / "cgroup.events").read_text():
        time.sleep(0.05)
    launch("next")
    assert not child.exists()
