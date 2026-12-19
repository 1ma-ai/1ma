import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Server, waitFor } from "../../../e2e/lib/servers.mjs";

const [release, home] = process.argv.slice(2);
const { launch } = await import(join(release, "service.mjs"));
const input = (text) => [{ type: "text", text, mentions: [] }];
async function completed(sdk, threadId, count, answer) {
  let last = [];
  const result = await waitFor("model turn", 90000, async () => {
    last = await sdk.threads.events.list({ threadId, limit: 200 });
    const done = last.filter((e) => e.type === "turn/completed").length;
    return done >= count || last.some((e) => e.type === "turn/failed" || e.type === "error");
  }).catch(() => false);
  const serialized = JSON.stringify(last);
  assert.ok(!serialized.includes("fixture-vendor-never-disclose"));
  if (
    !result ||
    !serialized.includes(answer) ||
    last.filter((e) => e.type === "turn/completed").length !== count
  ) {
    const codes = last.map((e) => e.type);
    const flags = [
      "Worker protocol or launch failed",
      "permission",
      "budget",
      "rejected",
      "NO_HISTORY",
      "timeout",
      "not found",
      "unauthorized",
      "Invalid model",
      "session/load",
      "session/resume",
      "session/new",
      "session/prompt",
      "session/set_model",
      "session/set_config_option",
      "session/list",
      "session/request_permission",
      "429",
      "502",
      "503",
    ].filter((k) => serialized.includes(k));
    throw Error("Turn " + count + " failed. Events " + codes + " diagnostics " + flags);
  }
  await sdk.threads.wait({ threadId, status: "idle", timeoutMs: 30000 });
}

const first = await launch("start", home);
let threadId;
try {
  writeFileSync(join(home, "ready"), "ready");
  await waitFor("private setup", 200000, () => existsSync(join(home, "connected")));
  const { sdk } = first;
  const server = new Server({ name: "company", root: home, port: 38886, packageDir: release });
  server.home = home;
  server.dataDir = join(home, "data");
  server.hostId = () =>
    sdk.hosts.list().then((hosts) => hosts.find((h) => h.status === "connected")?.id);
  const projectId = await server.createProject("Fixture", join(home, "repo"));
  const rpc = (method, params) =>
    sdk.plugins.callRpc({
      pluginId: "1ma-bots",
      method,
      input: params,
      outputSchema: { parse: (value) => value },
    });
  const { id: botId } = await rpc("bots.v1.create", {
    name: "CloudFixture",
    capabilities: ["dev"],
  });
  ({ threadId } = await rpc("bots.v1.startThread", {
    botId,
    request: {
      projectId,
      providerId: "acp-opencode",
      model: "acp-default",
      environment: { type: "project-default" },
      input: input("FIRST_TURN"),
    },
  }));
  await completed(sdk, threadId, 1, "FIRST_ANSWER");
} finally {
  await first.stop();
}
const second = await launch("start", home);
try {
  await second.sdk.threads.send({ threadId, mode: "auto", input: input("SECOND_TURN") });
  await completed(second.sdk, threadId, 2, "RESUMED_ANSWER");
} finally {
  await second.stop();
}
