import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

export async function startSession(request) {
  const init = await request(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.protocolVersion, 1);
  const session = await request(2, "session/new", { cwd: "/", mcpServers: [] });
  assert.ok(typeof session.sessionId === "string" && session.sessionId.trim().length > 0);
}

if (import.meta.main) {
  const [agent] = JSON.parse(readFileSync("/opt/1ma-worker/provider.json", "utf8"));
  assert.equal(agent.command, "/opt/1ma-worker/launcher.py");
  assert.deepEqual(agent.args, ["acp"]);
  const child = spawn(agent.command, agent.args, {
    cwd: "/",
    stdio: ["pipe", "pipe", "inherit"],
    env: { BB_THREAD_ID: "thr_bundleSmoke", PATH: "/usr/bin:/bin" },
    timeout: 90000,
  });
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  try {
    await startSession(async (id, method, params) => {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      for (;;) {
        const { value, done } = await reader.next();
        assert.ok(!done, "OpenCode closed during " + method);
        const reply = JSON.parse(value);
        if (reply.method === "session/update" && reply.id === undefined) continue;
        assert.equal(reply.id, id);
        assert.ok(!reply.error, "OpenCode refused " + method);
        return reply.result;
      }
    });
    console.log("Pinned OpenCode initialized and created a session through the worker launcher");
  } finally {
    child.stdin.end();
  }
}
