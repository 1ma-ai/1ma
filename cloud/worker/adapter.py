"""Worker-side stdio MCP. The trusted peer independently enforces the grant."""
import json
import socket
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    response = {"jsonrpc": "2.0", "id": msg["id"]}
    method = msg.get("method")
    if method == "initialize":
        response["result"] = {
            "protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
            "serverInfo": {"name": "conversation", "version": "1"},
        }
    elif method == "tools/list":
        response["result"] = {"tools": [{
            "name": "bot_read", "description": "Read this bot's identity and memory.",
            "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        }]}
    elif method == "ping":
        response["result"] = {}
    elif method == "tools/call":
        params = msg["params"]
        with socket.socket(socket.AF_UNIX) as sock:
            sock.settimeout(20)
            sock.connect("/bridge/tool")
            sock.sendall(json.dumps({"name": params["name"],
                                     "arguments": params.get("arguments", {})}).encode() + b"\n")
            reply = sock.makefile("rb").readline()
        if reply:
            response["result"] = json.loads(reply)
        else:
            response["error"] = {"code": -32602, "message": "Unavailable"}
    else:
        response["error"] = {"code": -32601, "message": "Unavailable"}
    print(json.dumps(response), flush=True)
