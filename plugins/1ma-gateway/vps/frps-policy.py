#!/usr/bin/env python3
"""frps server plugin (NewProxy): accepts only an https proxy for the gateway's domain.

frps asks this before it registers any proxy; anything else, or no answer, is refused.
Usage: frps-policy.py <listen port> <domain>
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(sys.argv[1])
DOMAIN = sys.argv[2]
BODY_MAX = 64 * 1024


def verdict(request):
    content = request.get("content") or {}
    if request.get("op") != "NewProxy":
        return "unexpected operation"
    if content.get("proxy_type") != "https":
        return "only https proxies are allowed"
    if content.get("custom_domains") != [DOMAIN] or content.get("subdomain"):
        return "only the gateway's domain is allowed"
    return None


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        reason = "bad request"
        if 0 < length <= BODY_MAX:
            try:
                reason = verdict(json.loads(self.rfile.read(length)))
            except (ValueError, AttributeError):
                reason = "bad request"
        answer = {"reject": False, "unchange": True} if reason is None else {
            "reject": True, "reject_reason": reason}
        body = json.dumps(answer).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
