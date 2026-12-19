import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import launcher


class Policy(unittest.TestCase):
    def setUp(self):
        self.bridge = {
            "name": "bb-bridge",
            "command": "/usr/bin/node",
            "args": ["/srv/provider/host.js", "--mcp-stdio"],
            "env": [
                {"name": "BB_ACP_DYNAMIC_TOOL_THREAD_ID", "value": "thr_a"},
                {"name": "BB_ACP_DYNAMIC_TOOL_TOKEN", "value": "sentinel"},
            ],
        }
        self.params = {
            "sessionId": "session-a",
            "cwd": "/srv/secret", "additionalDirectories": ["/srv/secret"],
            "mcpServers": [self.bridge, {"name": "other", "headers": ["sentinel"]}],
        }

    def test_only_local_adapter(self):
        for method in ("session/new", "session/load", "session/resume"):
            params = launcher.for_worker(method, self.params, "thr_a")
            self.assertEqual(params["cwd"], "/workspace")
            self.assertEqual(params.get("sessionId"), None if method == "session/new" else "session-a")
            self.assertNotIn("additionalDirectories", params)
            self.assertEqual(len(params["mcpServers"]), 1)
            self.assertNotIn("sentinel", str(params))
            self.assertNotIn("/srv/", str(params))
            self.assertEqual(self.bridge, launcher.bridge_for(self.params, "thr_a"))
        self.assertNotIn("fs", launcher.for_worker(
            "initialize", {"protocolVersion": 1, "clientCapabilities": {"fs": {"readTextFile": True}}}, "thr_a"
        )["clientCapabilities"])

    def test_no_context_confusion(self):
        for thread in ("thr_b", None):
            with self.assertRaises(ValueError):
                launcher.bridge_for(self.params, thread)
        with self.assertRaises(ValueError):
            launcher.bridge_for({"mcpServers": [self.bridge, self.bridge]}, "thr_a")
        self.assertIsNone(launcher.bridge_for({"mcpServers": []}, None))
        for method in ("session/fork", "authenticate", "unknown"):
            with self.assertRaises(ValueError):
                launcher.for_worker(method, self.params, "thr_a")

    def test_deny_reverse_calls_and_batch(self):
        for method in ("fs/read_text_file", "fs/write_text_file", "terminal/create",
                       "session/request_permission", "other"):
            self.assertFalse(launcher.can_forward({"method": method, "id": 1}))
        self.assertFalse(launcher.can_forward([{"method": "fs/read_text_file"}]))
        self.assertFalse(launcher.can_forward({"method": "session/update", "id": 2}))
        self.assertTrue(launcher.can_forward({"id": 1, "result": {}}))

    def test_tool_scope(self):
        self.assertTrue(launcher.allowed_call({"name": "bot_read", "arguments": {}}))
        for args in ({"threadId": "thr_b"}, {"path": "/srv/secret"}, None):
            self.assertFalse(launcher.allowed_call({"name": "bot_read", "arguments": args}))
        for name in ("bot_message", "bot_key_store", "call_tool", "bot_telegram_send"):
            self.assertFalse(launcher.allowed_call({"name": name, "arguments": {}}))


unittest.main()
