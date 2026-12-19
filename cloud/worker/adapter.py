"""Worker-side stdio MCP. The trusted peer independently enforces the grant."""
import json
import socket
import sys


def forward(params):
    with socket.socket(socket.AF_UNIX) as sock:
        sock.settimeout(45)
        sock.connect("/bridge/tool")
        sock.sendall(json.dumps(params, ensure_ascii=False, separators=(",", ":")).encode() + b"\n")
        with sock.makefile("rb") as stream:
            return json.loads(stream.readline())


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
    elif method == "ping":
        response["result"] = {}
    elif method in ("tools/list", "tools/call"):
        try:
            if method == "tools/list":
                result = forward({"method": method})
            else:
                params = msg["params"]
                result = forward({"name": params["name"], "arguments": params.get("arguments", {})})
            if result is None:
                response["error"] = {"code": -32602, "message": "Denied by worker policy"}
            else:
                response["result"] = result
        except (KeyError, TypeError, ValueError, OSError):
            response["error"] = {"code": -32603, "message": "Unavailable"}
    else:
        response["error"] = {"code": -32601, "message": "Unavailable"}
    print(json.dumps(response), flush=True)
