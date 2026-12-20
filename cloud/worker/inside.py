"""Private loopback has one listener, forwarding to the dedicated model socket."""
import errno
import json
import os
import socket
import subprocess
from pathlib import Path

import seccomp

# Only UNIX and IPv4 sockets. In particular no VM-host transport, kernel
# keyrings, or asynchronous kernel calls that bypass syscall filtering.
policy = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
deny = seccomp.ERRNO(errno.EPERM)
for operation in ("socket", "socketpair"):
    policy.add_rule(deny, operation, seccomp.Arg(0, seccomp.GT, socket.AF_INET))
for operation in ("io_uring_setup", "keyctl", "add_key", "request_key", "ptrace",
                  "perf_event_open", "bpf", "setns", "unshare"):
    policy.add_rule(deny, operation)
policy.load()

settings = json.loads(Path("/proxy.json").read_text())
model = settings["model"]
host = "127.0.0.1"
with socket.socket() as sock:
    sock.bind((host, 18080))
    port = sock.getsockname()[1]
    sock.listen()
    proxy = subprocess.Popen(
        ["/usr/bin/socat", f"ACCEPT-FD:{sock.fileno()},fork", "UNIX-CONNECT:/bridge/model"],
        pass_fds=(sock.fileno(),), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    config = {
        "autoupdate": False, "enabled_providers": ["company"],
        "model": f"company/{model}",
        "provider": {"company": {
            "npm": "@ai-sdk/openai-compatible", "name": "Company",
            "options": {"baseURL": f"http://{host}:{port}/v1", "apiKey": settings["key"]},
            "models": {model: {
                "name": model, "limit": settings["limit"],
                "modalities": {"input": ["text"], "output": ["text"]},
            }},
        }},
    }
    env = {**os.environ, "OPENCODE_CONFIG_CONTENT": json.dumps(config),
           "OPENCODE_DISABLE_AUTOUPDATE": "1", "OPENCODE_DISABLE_MODELS_FETCH": "1",
           "OPENCODE_CLIENT": "acp", "OPENCODE_ENABLE_QUESTION_TOOL": "false"}
    try:
        raise SystemExit(subprocess.call(["/opencode", "acp"], env=env))
    finally:
        proxy.terminate()
        proxy.wait()
