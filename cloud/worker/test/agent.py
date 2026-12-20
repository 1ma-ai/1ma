#!/usr/bin/python3 -I
"""Offline ACP fixture on an ephemeral runner. Only booleans leave the fixture."""
import http.client
import json
import os
from pathlib import Path
import subprocess
import sys
import uuid
from urllib.parse import unquote, urlsplit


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
    env = {**os.environ, **{e["name"]: e["value"] for e in server["env"]}}
    with subprocess.Popen([server["command"], *server["args"]], text=True, env=env,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        def request(number, method, params):
            print(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": params}),
                  file=proc.stdin, flush=True)
            return json.loads(proc.stdout.readline())

        def call(number, name, arguments):
            return request(number, "tools/call", {"name": name, "arguments": arguments})

        def denied(number, name, arguments):
            return call(number, name, arguments).get("error") == {
                "code": -32602, "message": "Denied by worker policy"}

        try:
            request(1, "initialize", {"protocolVersion": "2024-11-05", "capabilities": {}})
            listed = request(2, "tools/list", {})["result"]["tools"]
            names = {t["name"] for t in listed}
            if server["name"] == "bb-bridge":
                return {"connectListed": "bot_telegram_connect" in names,
                        "webhookListed": "bot_propose_webhook" in names}

            fact = str(uuid.uuid4())
            update = call(3, "bot_memory_update", {"action": "append", "fact": fact})
            read = call(4, "bot_read", {}).get("result")
            return {
                "tool": "CloudFixture" in str(read),
                "grants": names == {"bot_read", "bot_memory_update"},
                "memory": "result" in update and not update["result"].get("isError") and fact in str(read),
                "threadDenied": denied(5, "bot_read", {"threadId": "thr_other"}),
                "connectDenied": denied(6, "bot_telegram_connect", {}),
                "webhookDenied": denied(7, "bot_propose_webhook", {"body": "{}"}),
            }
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
    if server and server["name"] in {"bb-bridge", "conversation"}:
        result.update(check_tool(server))
    if server and server["name"] == "conversation":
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
        if msg["params"]["prompt"][0] == {"type": "text", "text": "smoke"}:
            Path("round-trip").write_text("workspace-ok")
            if not model():
                raise RuntimeError("Proxy self-test failed")
            docs = []
            prior = Path("prior-link")
            previous = Path(prior.read_text()) if prior.exists() else None
            reopened = previous.read_text() if previous and readable(previous) else None
            for part in msg["params"]["prompt"]:
                if part["type"] == "resource_link":
                    path = Path(unquote(urlsplit(part["uri"]).path))
                    if readable(path):
                        docs.append(path.read_text())
                        prior.write_text(str(path))
            config = json.loads(os.environ["OPENCODE_CONFIG_CONTENT"])
            limit = config["provider"]["company"]["models"]["company"].get("limit")
            send(id=msg["id"], result={"stopReason": "end_turn", "documents": docs, "limit": limit,
                                     "reopened": reopened})
            continue
        report = probe(msg["params"], session, server)
        text = "REPLY_" + json.dumps(report).encode().hex() + "_END"
        send(method="session/update", params={"sessionId": session, "update": {
            "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}}})
        result = {"stopReason": "end_turn"}
    if "id" in msg:
        send(id=msg["id"], result=result)
