#!/usr/bin/python3 -I
"""Trusted end of the ACP pipes. Only this process gets the service environment."""
import asyncio
import json
import os
import re
import signal
import stat
import sys
import tempfile
from pathlib import Path
from urllib.parse import unquote

ROOT = Path("/opt/1ma-worker")
RUNTIME = Path("/run/1ma-worker")
SESSIONS = {"session/new", "session/load", "session/resume"}
LIMIT = 8 * 1024 * 1024
STORAGE = Path("/var/lib/1ma/data/thread-storage")
ATTACHMENT_LIMIT = 20 * 1024 * 1024
TOOL_REQUEST_LIMIT = 32 * 1024
TOOL_NAMES = {"bot_read", "bot_memory_update", "bot_propose_email", "bot_propose_webhook", "bot_propose_task"}
LIST_TOOLS = {"method": "tools/list"}
CLEAN = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
PIPE = asyncio.subprocess.PIPE


def bridge_for(params, thread):
    bridges = [s for s in params.get("mcpServers", []) if s["name"] == "bb-bridge"]
    if not bridges:
        return None
    bridge, = bridges
    ids = [e["value"] for e in bridge["env"] if e["name"] == "BB_ACP_DYNAMIC_TOOL_THREAD_ID"]
    if not thread or ids != [thread] or bridge["args"][-1] != "--mcp-stdio":
        raise ValueError("Unexpected tool bridge")
    return bridge


def attachment(source, remaining):
    if source.resolve(strict=True) != source:
        return None
    fd = os.open(source, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_size > remaining
                or Path(f"/proc/self/fd/{fd}").resolve(strict=True) != source):
            return None
        data = file.read(remaining + 1)
        if len(data) == info.st_size:
            return data


def staged_files(root, directory):
    candidates = []
    try:
        if root.resolve(strict=True) == root:
            for source in root.iterdir():
                if source.name.startswith(".bb-attachment-") and source.name.endswith(".partial"):
                    continue
                try:
                    info = source.lstat()
                except OSError:
                    continue
                if stat.S_ISREG(info.st_mode):
                    candidates.append((info.st_mtime_ns, source))
    except (OSError, RuntimeError):
        pass

    remaining = ATTACHMENT_LIMIT
    selected = {}
    for _, source in sorted(candidates, reverse=True):
        try:
            data = attachment(source, remaining)
        except (OSError, RuntimeError, ValueError):
            continue
        if data is not None:
            selected[source.name] = data
            remaining -= len(data)
        if not remaining:
            break

    # Only the launcher writes here. A separate directory keeps user file
    # names away from the sockets and inherits the bridge group under umask 077.
    directory.mkdir(exist_ok=True)
    directory.chmod(0o2750)
    for copy in directory.iterdir():
        if copy.name not in selected or copy.read_bytes() != selected[copy.name]:
            copy.unlink()
    for name, data in selected.items():
        copy = directory / name
        if not copy.exists():
            with copy.open("xb") as file:
                file.write(data)
                file.flush()
                os.fchmod(file.fileno(), 0o440)
    return selected.keys()


def prompt_parts(parts, thread, directory):
    root = STORAGE / thread / "Attachments" if thread else None
    staged = staged_files(root, directory / "attachments") if root else set()
    linked = set()
    for part in parts:
        if part.get("type") != "resource_link":
            yield part
            continue
        uri = part.get("uri")
        if not root or not isinstance(uri, str) or not uri.startswith("file:///"):
            continue
        # bb emits the raw filename. Also accept an escaped file URI.
        source = Path(uri.removeprefix("file://"))
        if source.parent != root:
            continue
        if source.name not in staged:
            source = Path(unquote(str(source)))
        if source.parent != root or source.name not in staged or source in linked:
            continue
        linked.add(source)
        target = Path("/bridge/attachments") / source.name
        yield {**part, "uri": target.as_uri()}


def for_worker(method, params, thread, directory=None):
    if method == "initialize":
        return {"protocolVersion": params["protocolVersion"], "clientCapabilities": {}}
    if method in SESSIONS:
        tools = [] if bridge_for(params, thread) is None else [{
            "name": "conversation", "command": "/usr/bin/python3",
            "args": ["-I", "/adapter.py"], "env": [],
        }]
        return {"cwd": "/workspace", "mcpServers": tools,
                **({} if method == "session/new" else {"sessionId": params["sessionId"]})}
    if method == "session/prompt":
        if directory is None:
            raise ValueError("Missing launch directory")
        return {**params, "prompt": list(prompt_parts(params["prompt"], thread, directory))}
    if method in {"session/cancel", "session/close", "session/set_model",
                  "session/set_mode", "session/set_config_option"}:
        return params
    raise ValueError("Unsupported ACP operation")


def can_forward(message):
    if not isinstance(message, dict):
        return False
    if "method" not in message:
        return "id" in message and ("result" in message or "error" in message)
    return message["method"] == "session/update" and "id" not in message


def allowed_call(params):
    if not (isinstance(params, dict) and params.keys() == {"name", "arguments"}
            and isinstance(params["name"], str) and params["name"] in TOOL_NAMES
            and isinstance(params["arguments"], dict)):
        return False
    if params["name"] == "bot_propose_task":
        args = params["arguments"]
        limits = {"name": 80, "cron": 128, "instructions": 2400}
        return args.keys() == limits.keys() and all(
            isinstance(args[k], str) and 0 < len(args[k]) <= size and args[k].strip()
            for k, size in limits.items())
    return True


async def send(stream, message):
    stream.write(json.dumps(message, allow_nan=False, separators=(",", ":")).encode() + b"\n")
    await stream.drain()


async def stop(child):
    if child.returncode is None:
        child.terminate()
        try:
            await asyncio.wait_for(child.wait(), 2)
        except TimeoutError:
            child.kill()
            await child.wait()


async def query_bridge(bridge, params):
    # This descriptor comes only from the parent, never from the agent. Ask the
    # supplied stdio server directly so its thread binding stays outside the jail.
    env = {e["name"]: e["value"] for e in bridge["env"]
           if e["name"].startswith("BB_ACP_DYNAMIC_TOOL")}
    child = await asyncio.create_subprocess_exec(
        bridge["command"], *bridge["args"], env={**CLEAN, **env}, cwd="/",
        stdin=PIPE, stdout=PIPE, stderr=asyncio.subprocess.DEVNULL, limit=LIMIT)

    async def request(number, method, params):
        await send(child.stdin, {"jsonrpc": "2.0", "id": number, "method": method, "params": params})
        while line := await child.stdout.readline():
            reply = json.loads(line)
            if reply.get("id") == number:
                return reply["result"]
        raise ValueError("Closed tool server")

    try:
        await request(1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                                        "clientInfo": {"name": "conversation", "version": "1"}})
        await send(child.stdin, {"jsonrpc": "2.0", "method": "notifications/initialized"})
        # Read this task's grants on the same connection as the call. A worker
        # may skip discovery or keep a stale list after a package change.
        listing = await request(2, "tools/list", {})
        tools = {t["name"]: t for t in listing["tools"] if t["name"] in TOOL_NAMES}
        if params == LIST_TOOLS:
            return {"tools": list(tools.values())}
        tool = tools.get(params["name"])
        if tool is None or params["arguments"].keys() - tool["inputSchema"].get("properties", {}).keys():
            return None
        return await request(3, "tools/call", params)
    finally:
        await stop(child)


class Conversation:
    def __init__(self, thread):
        self.thread = thread
        self.bridge = None
        self.busy = False

    async def tool(self, reader, writer):
        try:
            async with asyncio.timeout(40):
                line = await reader.readline()
                if len(line) > TOOL_REQUEST_LIMIT or self.busy or self.bridge is None:
                    return
                params = json.loads(line)
                if params != LIST_TOOLS and not allowed_call(params):
                    await send(writer, None)
                    return
                self.busy = True
                try:
                    await send(writer, await query_bridge(self.bridge, params))
                finally:
                    self.busy = False
        except (TimeoutError, KeyError, ValueError, OSError, RecursionError):
            pass
        finally:
            writer.close()

    async def incoming(self, reader, child, directory):
        while line := await reader.readline():
            msg = json.loads(line)
            method = msg["method"]
            params = msg.get("params", {})
            if method in SESSIONS:
                self.bridge = bridge_for(params, self.thread)
            if method == "session/close":
                self.bridge = None
            await send(child.stdin, {"jsonrpc": "2.0", "method": method,
                                     **({"id": msg["id"]} if "id" in msg else {}),
                                     "params": for_worker(method, params, self.thread, directory)})


async def outgoing(child):
    while line := await child.stdout.readline():
        msg = json.loads(line)
        if can_forward(msg):
            print(json.dumps(msg, allow_nan=False), flush=True)
        elif isinstance(msg, dict) and "id" in msg:
            await send(child.stdin, {"jsonrpc": "2.0", "id": msg["id"],
                                     "error": {"code": -32601, "message": "Unavailable"}})
        else:
            raise ValueError("Unexpected ACP message")


async def run(directory):
    thread = os.environ.get("BB_THREAD_ID")
    if thread is not None and not re.fullmatch(r"thr_[a-zA-Z0-9_-]{1,100}", thread):
        raise ValueError("Invalid task")
    session = Conversation(thread)
    config = json.loads((ROOT / "proxy.json").read_text())
    port = config["port"]
    if type(port) is not int or not 1024 <= port <= 65535:
        raise ValueError("Invalid proxy port")
    directory.chmod(0o2750)
    tools = await asyncio.start_unix_server(session.tool, directory / "tool", limit=TOOL_REQUEST_LIMIT)
    (directory / "tool").chmod(0o660)
    # socat connects to one fixed endpoint. The worker supplies no address.
    proxy = await asyncio.create_subprocess_exec(
        "/usr/bin/socat", f"UNIX-LISTEN:{directory}/model,mode=0660,fork,max-children=16",
        f"TCP4:127.0.0.1:{port}", cwd="/", env=CLEAN, start_new_session=True,
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL)
    try:
        async with asyncio.timeout(5):
            while not (directory / "model").exists():
                if proxy.returncode is not None:
                    raise RuntimeError("Proxy socket failed")
                await asyncio.sleep(.01)
        child = await asyncio.create_subprocess_exec(
            "/usr/bin/sudo", "-n", "-u", "1ma-worker", "--", str(ROOT / "sandbox.py"),
            directory.name, thread or "discovery", stdin=PIPE, stdout=PIPE,
            cwd="/", env=CLEAN, limit=LIMIT)
        try:
            reader = asyncio.StreamReader(limit=LIMIT)
            await asyncio.get_running_loop().connect_read_pipe(
                lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
            jobs = [asyncio.create_task(coro) for coro in
                    (session.incoming(reader, child, directory), outgoing(child), proxy.wait())]
            done, pending = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
            for job in pending:
                job.cancel()
            for job in done:
                job.result()
        finally:
            await stop(child)
    finally:
        tools.close()
        if proxy.returncode is None:
            os.killpg(proxy.pid, signal.SIGTERM)
        await proxy.wait()


async def main():
    task = asyncio.current_task()
    for sig in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(sig, task.cancel)
    with tempfile.TemporaryDirectory(dir=RUNTIME) as directory:
        await run(Path(directory))


if __name__ == "__main__":
    if sys.argv[1:] != ["acp"]:
        sys.exit(64)
    try:
        asyncio.run(main())
    except asyncio.CancelledError:
        pass
    except Exception:
        sys.exit("Worker protocol or launch failed")
