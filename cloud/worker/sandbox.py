#!/usr/bin/python3 -I
"""The only command the service may run as 1ma-worker."""
import os
import re
import sys
from pathlib import Path

launch, thread = sys.argv[1:]
if not re.fullmatch(r"tmp[a-z0-9_]{8}", launch):
    raise SystemExit(64)

root = Path("/opt/1ma-worker")
sockets = Path("/run/1ma-worker") / launch
mounts = []
if thread == "discovery":
    mounts = ["--tmpfs", "/home/worker", "--tmpfs", "/workspace"]
else:
    if not re.fullmatch(r"thr_[a-zA-Z0-9_-]{1,100}", thread):
        raise SystemExit(64)
    state = Path("/var/lib/1ma-worker") / thread
    for name in ("home", "workspace"):
        path = state / name
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        mounts.extend(["--bind", str(path), "/home/worker" if name == "home" else "/workspace"])

# Neither the parent of the two writable mounts nor the host project is mounted.
os.execve("/usr/bin/bwrap", [
    "bwrap", "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-net",
    "--unshare-uts", "--unshare-ipc", "--unshare-cgroup", "--cap-drop", "ALL",
    "--new-session", "--die-with-parent", "--hostname", "worker",
    "--clearenv", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "HOME", "/home/worker",
    "--setenv", "LANG", "C.UTF-8",
    "--ro-bind", "/usr/bin", "/usr/bin", "--ro-bind", "/usr/lib", "/usr/lib",
    "--ro-bind", "/usr/lib64", "/usr/lib64", "--symlink", "usr/bin", "/bin",
    "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
    "--ro-bind", str(root / "opencode"), "/opencode",
    "--ro-bind", str(root / "adapter.py"), "/adapter.py",
    "--ro-bind", str(root / "inside.py"), "/inside.py",
    "--ro-bind", str(root / "proxy.json"), "/proxy.json",
    "--ro-bind", str(sockets), "/bridge",
    *mounts, "--chdir", "/workspace", "--remount-ro", "/",
    "--", "/usr/bin/python3", "-I", "/inside.py",
], {})
