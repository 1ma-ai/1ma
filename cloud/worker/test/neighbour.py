"""Run two synthetic ACP agents inside the delegated company unit in Actions."""
import json
from pathlib import Path
import subprocess
import sys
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
    print(json.dumps({"id": 1, "method": method, "params": {"protocolVersion": 1}}),
          file=proc.stdin, flush=True)


with ExitStack() as stack:
    idle = launch("idle")
    hog = launch("hog")
    child = workers / str(hog.pid)
    if child.exists():
        assert int((child / "memory.max").read_text()) == 1024**3
        assert int((child / "pids.max").read_text()) == 128
        (child / "memory.max").write_text(str(128 * 1024**2))
    ask(hog, "session/prompt")
    assert hog.wait(timeout=20) != 0
    assert idle.poll() is None, "idle neighbour was killed"
    ask(idle, "initialize")
    assert json.loads(idle.stdout.readline())["id"] == 1
    assert (workers / str(idle.pid)).is_dir()
    assert int(dict(line.split() for line in (child / "memory.events").read_text().splitlines())["oom_kill"]) > 0
    launch("next")
    assert not child.exists()
