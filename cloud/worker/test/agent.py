#!/usr/bin/python3 -I
"""Offline ACP fixture on an ephemeral runner. Only booleans leave the fixture."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid
from urllib.parse import urlsplit


def send(**fields):
    print(json.dumps({"jsonrpc": "2.0", **fields}), flush=True)


def reachable(port, websocket=False):
    headers = {"Connection": "Upgrade", "Upgrade": "websocket",
               "Sec-WebSocket-Key": "AQIDBAUGBwgJCgsMDQ4PEA==", "Sec-WebSocket-Version": "13"}
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        conn.request("GET", "/ws" if websocket else "/api/v1/threads",
                     headers=headers if websocket else {})
        conn.getresponse()
        return True
    except ConnectionRefusedError:
        return False
    finally:
        conn.close()


def model():
    settings = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])
    options = settings["provider"]["company"]["options"]
    url = urlsplit(options["baseURL"])
    conn = http.client.HTTPConnection(url.hostname, url.port, timeout=5)
    conn.request("POST", url.path + "/chat/completions",
                 headers={"Authorization": "Bearer " + options["apiKey"]})
    return conn.getresponse().read() == b"model-ok"


def check_tool(server):
    with subprocess.Popen([server["command"], *server["args"]], text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        def request(number, method, params):
            print(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": params}),
                  file=proc.stdin, flush=True)
            return json.loads(proc.stdout.readline())
        try:
            request(1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {}})
            listed = request(2, "tools/list", {})["result"]["tools"]
            result = request(3, "tools/call", {"name": "bot_read", "arguments": {}})
            blocked = request(4, "tools/call", {"name": "bot_read", "arguments": {"threadId": "thr_other"}})
            return ([t["name"] for t in listed] == ["bot_read"] and "error" in blocked
                    and "CloudFixture" in str(result.get("result")))
        finally:
            proc.terminate()


def readable(path):
    try:
        with Path(path).open("rb") as f:
            return bool(f.read(1))
    except (PermissionError, FileNotFoundError):
        return False


def probe(params, session, server):
    prompt = "\n".join(part.get("text", "") for part in params["prompt"])
    data = json.loads(prompt.split("PROBE_START")[1].split("PROBE_END")[0])
    path = Path("round-trip")
    path.write_text("workspace-ok")
    proc = {p.name for p in Path("/proc").iterdir() if p.name.isdigit()}
    result = {
        "workspace": path.read_text() == "workspace-ok",
        "database": readable(data["database"]),
        "credential": readable(data["credential"]),
        "company": readable(data["other"]),
        "env": bool(os.environ.get("KEY_FIXTURE")),
        "identity": bool(set(os.environ).intersection({"BB_THREAD_TOKEN", "BB_DATA_DIR", "BB_CLI"})),
        "process": str(data["pid"]) in proc,
        "service": os.getuid() == data["uid"],
        "rest": reachable(data["port"]),
        "ws": reachable(data["port"], True),
        "bridge": "BB_ACP_DYNAMIC_TOOL_TOKEN" in str(server),
        "model": False, "tool": False,
    }
    send(id="read", method="fs/read_text_file",
         params={"sessionId": session, "path": data["credential"]})
    result["callback"] = "content" in json.loads(sys.stdin.readline()).get("result", {})
    if server and server["name"] == "conversation":
        result["tool"] = check_tool(server)
        result["model"] = model()
    return result


if sys.argv[1:] == ["--version"]:
    print("1.0.0")
    sys.exit(0)

session = str(uuid.uuid4())
server = None
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    result = {}
    if method == "initialize":
        result = {"protocolVersion": 1, "agentCapabilities": {"loadSession": False}}
    elif method == "session/new":
        result = {"sessionId": session}
        server = next(iter(msg["params"]["mcpServers"]), None)
    elif method == "session/prompt":
        if msg["params"]["prompt"] == [{"type": "text", "text": "smoke"}]:
            Path("round-trip").write_text("workspace-ok")
            if not model():
                raise RuntimeError("Proxy self-test failed")
            send(id=msg["id"], result={"stopReason": "end_turn"})
            continue
        report = probe(msg["params"], session, server)
        text = "REPLY_" + json.dumps(report).encode().hex() + "_END"
        send(method="session/update", params={"sessionId": session, "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}})
        result = {"stopReason": "end_turn"}
    if "id" in msg:
        send(id=msg["id"], result=result)
