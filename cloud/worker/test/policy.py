import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import launcher


class Policy(unittest.IsolatedAsyncioTestCase):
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

    def test_only_bounded_regular_files_from_this_thread(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(launcher, "STORAGE", Path(folder)):
            base = Path(folder)
            directory = base / "launch"
            directory.mkdir()
            root = base / "thr_a/Attachments"
            root.mkdir(parents=True)
            other = base / "thr_b/Attachments"
            other.mkdir(parents=True)
            (other / "other").write_text("private")
            (root / "alias").symlink_to(other / "other")
            (root / "ok file").write_text("ok")
            (root / "large").write_text("large")
            os.mkfifo(root / "fifo")
            links = [{"type": "resource_link", "uri": path.as_uri()}
                     for path in (root / "alias", other / "other", root / "fifo",
                                  root / "large", root / "ok file", root / "ok file")]
            with patch.object(launcher, "ATTACHMENT_LIMIT", 3):
                parts = launcher.for_worker("session/prompt", {"prompt": links}, "thr_a", directory)
            link, = parts["prompt"]
            self.assertTrue(link["uri"].startswith("file:///bridge/"))
            self.assertEqual([p.read_text() for p in (directory / "attachments").iterdir()], ["ok"])

    def test_stable_attachment_names_eviction_and_removal(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(launcher, "STORAGE", Path(folder)), \
                patch.object(launcher, "ATTACHMENT_LIMIT", 4):
            root = Path(folder) / "thr_a/Attachments"
            root.mkdir(parents=True)
            directory = Path(folder) / "launch"
            directory.mkdir()
            older = root / "invoice #1"
            older.write_text("one")
            os.utime(older, (1, 1))
            (root / ".bb-attachment-test.partial").write_text("held")
            part = {"type": "resource_link", "uri": older.as_uri()}
            first = list(launcher.prompt_parts([part], "thr_a", directory))
            self.assertEqual(first, [{**part, "uri": "file:///bridge/attachments/invoice%20%231"}])
            staged = directory / "attachments" / older.name
            inode = staged.stat().st_ino
            list(launcher.prompt_parts([], "thr_a", directory))
            self.assertEqual(staged.stat().st_ino, inode)
            newest = root / "model"
            newest.write_text("two")
            self.assertEqual(list(launcher.prompt_parts([part], "thr_a", directory)), [])
            self.assertFalse(staged.exists())
            copy = directory / "attachments" / newest.name
            self.assertEqual(copy.read_text(), "two")
            newest.unlink()
            list(launcher.prompt_parts([], "thr_a", directory))
            self.assertFalse(copy.exists())
            self.assertEqual(staged.read_text(), "one")
            older.unlink()
            older.symlink_to(copy.parent)
            list(launcher.prompt_parts([], "thr_a", directory))
            self.assertFalse(staged.exists())

    def test_deny_reverse_calls_and_batch(self):
        for method in ("fs/read_text_file", "fs/write_text_file", "terminal/create",
                       "session/request_permission", "other"):
            self.assertFalse(launcher.can_forward({"method": method, "id": 1}))
        self.assertFalse(launcher.can_forward([{"method": "fs/read_text_file"}]))
        self.assertFalse(launcher.can_forward({"method": "session/update", "id": 2}))
        self.assertTrue(launcher.can_forward({"id": 1, "result": {}}))

    async def asyncSetUp(self):
        self.conversation = launcher.Conversation("thr_a")
        self.conversation.bridge = launcher.bridge_for(self.params, "thr_a")
        self.tools = [
            {"name": name, "description": "from host: " + name,
             "inputSchema": {"type": "object", "properties": {k: {"type": "string"} for k in keys}}}
            for name, keys in [
                ("bot_read", ()), ("bot_memory_update", ("action", "fact", "content")),
                ("bot_propose_email", ("to", "subject", "body")), ("bot_telegram_connect", ()),
            ]
        ]
        self.calls = []
        self.result = {"content": [{"type": "text", "text": "refused"}], "isError": True}
        self.spawn = self.enterContext(patch("asyncio.create_subprocess_exec", side_effect=self.host))

    def host(self, *args, env, **kwargs):
        self.assertEqual(args, (self.bridge["command"], *self.bridge["args"]))
        self.assertEqual(env["BB_ACP_DYNAMIC_TOOL_THREAD_ID"], "thr_a")
        self.assertEqual(env["BB_ACP_DYNAMIC_TOOL_TOKEN"], "sentinel")
        stdout = asyncio.StreamReader()

        def respond(line):
            msg = json.loads(line)
            if "id" not in msg:
                return
            if msg["method"] == "initialize":
                result = {}
            elif msg["method"] == "tools/list":
                result = {"tools": self.tools}
            else:
                self.assertEqual(msg["method"], "tools/call")
                self.calls.append(msg["params"])
                result = self.result
            stdout.feed_data(json.dumps({"id": msg["id"], "result": result}).encode() + b"\n")

        return Mock(stdin=Mock(write=respond, drain=AsyncMock()), stdout=stdout, returncode=0)

    async def request(self, params):
        reader = asyncio.StreamReader()
        reader.feed_data(json.dumps(params, ensure_ascii=False).encode() + b"\n")
        writer = Mock(drain=AsyncMock())
        await self.conversation.tool(reader, writer)
        if not writer.write.called:
            return "closed"
        return json.loads(writer.write.call_args.args[0])

    async def test_list_and_recheck_grants(self):
        with self.subTest("discovery"):
            self.assertEqual(await self.request({"method": "tools/list"}), {"tools": self.tools[:3]})
        for name in ("bot_telegram_connect", "bot_message", "bot_key_store", "call_tool",
                     "bot_telegram_send", "bot_propose_webhook"):
            with self.subTest(name=name):
                self.assertIsNone(await self.request({"name": name, "arguments": {}}))
        self.tools.pop(1)
        self.assertIsNone(await self.request({"name": "bot_memory_update",
                                              "arguments": {"action": "append", "fact": "gone"}}))
        self.assertFalse(self.calls)

    async def test_proposals_and_plugin_refusal(self):
        self.tools.append({"name": "bot_propose_webhook", "description": "from host",
                           "inputSchema": {"type": "object", "properties": {"body": {}}}})
        for name, args in [
            ("bot_propose_email", {"to": "test@example.org", "subject": "status", "body": "ok"}),
            ("bot_propose_webhook", {"body": "{}"}),
        ]:
            with self.subTest(name=name):
                params = {"name": name, "arguments": args}
                self.assertEqual(await self.request(params), self.result)
                self.assertEqual(self.calls.pop(), params)

    async def test_scheduled_task_bound_to_current_chat(self):
        args = {"name": "Replies", "cron": "0 9 * * *", "instructions": "Check replies"}
        self.tools.append({"name": "bot_propose_task", "description": "from host",
                           "inputSchema": {"type": "object", "properties": {k: {} for k in args}}})
        for extra in ({"enabled": True}, {"timezone": "UTC"}, {"chatId": 1},
                      {"name": []}, {"instructions": "x" * 2401}, {"cron": ""}):
            self.assertIsNone(await self.request({"name": "bot_propose_task", "arguments": {**args, **extra}}))
        self.assertFalse(self.calls)
        params = {"name": "bot_propose_task", "arguments": args}
        self.assertEqual(await self.request(params), self.result)
        self.assertEqual(self.calls, [params])

    async def test_argument_boundary(self):
        for args in (None, [], "{}", 1):
            with self.subTest(kind=type(args).__name__):
                self.assertIsNone(await self.request({"name": "bot_memory_update", "arguments": args}))
        self.assertEqual(await self.request({"name": "bot_memory_update",
                                             "arguments": {"content": "é" * 16384}}), "closed")
        self.spawn.assert_not_called()
        params = {"name": "bot_memory_update",
                  "arguments": {"action": "overwrite", "content": "文" * 3000}}
        self.assertEqual(await self.request(params), self.result)
        self.assertEqual(self.calls, [params])

    async def test_worker_cannot_supply_context(self):
        for key, value in [("threadId", "thr_b"), ("path", "/srv/secret"), ("command", "other"),
                           ("bridge", self.bridge), ("recipient", "other")]:
            for params in [{"name": "bot_read", "arguments": {}, key: value},
                           {"name": "bot_read", "arguments": {key: value}},
                           {"name": "bot_memory_update", "arguments": {"action": "append", key: value}}]:
                with self.subTest(key=key):
                    self.assertIsNone(await self.request(params))
        self.assertFalse(self.calls)
        self.assertEqual(await self.request({"name": "bot_read", "arguments": {}}), self.result)

    async def test_busy_or_unbound(self):
        self.conversation.busy = True
        self.assertEqual(await self.request({"method": "tools/list"}), "closed")
        self.conversation.busy = False
        self.conversation.bridge = None
        self.assertEqual(await self.request({"name": "bot_read", "arguments": {}}), "closed")
        self.spawn.assert_not_called()


unittest.main()
