import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { inventory, verify } from "./manifest.mjs";
import { checkPolicy, checkResponse, pluginsReady, routes } from "./policy.mjs";
import { answered } from "./telegram.mjs";

const source = "a".repeat(40);
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "bundle-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/node"), "a");
  symlinkSync("node", join(root, "bin/runtime"));
  return { root, manifest: { source, files: inventory(root) } };
}

test("refuse a one-byte change and an extra file", () => {
  const { root, manifest } = fixture();
  verify(root, manifest, source);
  writeFileSync(join(root, "bin/node"), "b");
  assert.throws(() => verify(root, manifest, source), /inventory/);
  writeFileSync(join(root, "bin/node"), "a");
  writeFileSync(join(root, "extra"), "");
  assert.throws(() => verify(root, manifest, source), /inventory/);
});

test("refuse a different source revision and links out of the installation", () => {
  const { root, manifest } = fixture();
  assert.throws(() => verify(root, manifest, "b".repeat(40)), /source/);
  symlinkSync("../../elsewhere", join(root, "bin/extra"));
  assert.throws(() => inventory(root), /link/);
});

const settings = {
  experiments: { serverRoutes: true, pluginUpdates: false, mcpGateway: false },
  requireSignIn: true,
  routes: [],
  generalSettings: {
    localNetworkEnabled: false,
    machineServerUrl: null,
    idleProviderSessionTimeoutMinutes: 5,
  },
};
const app = {
  support: { kind: "unsupported", reason: "unmanaged" },
  autoUpdate: false,
  scheduled: null,
};
const switches = { providers: false, plugins: false, otherPlugins: false };
test("read both sign-in controls and reject LAN, automatic and pending updates", () => {
  checkPolicy(settings, app, switches);
  for (const change of [
    { experiments: { ...settings.experiments, serverRoutes: false } },
    { requireSignIn: false },
    { generalSettings: { ...settings.generalSettings, idleProviderSessionTimeoutMinutes: 30 } },
    { routes: [{}] },
    { generalSettings: { localNetworkEnabled: true } },
  ])
    assert.throws(() => checkPolicy({ ...settings, ...change }, app, switches));
  for (const change of [
    { autoUpdate: true },
    { scheduled: {} },
    { support: { kind: "supported" } },
  ])
    assert.throws(() => checkPolicy(settings, { ...app, ...change }, switches));
  for (const key of Object.keys(switches))
    assert.throws(() => checkPolicy(settings, app, { ...switches, [key]: true }));
});

test("reject anonymous REST and socket success, wrong plugin responses and public data leaks", async () => {
  for (const route of routes) {
    await assert.rejects(checkResponse(route, new Response("private")));
  }
  assert.ok(routes.some((r) => r.path === "/ws"));
  assert.ok(routes.some((r) => r.path === "/api/v1/threads"));
  assert.ok(routes.some((r) => r.path.endsWith("/http/hooks")));
});

test("a reply must reach the right Telegram chat and match the requested message", () => {
  const sent = [{ params: { chat_id: 12, text: "sentinel" } }];
  assert.equal(answered(sent, 12, "sentinel"), true);
  assert.equal(answered(sent, 13, "sentinel"), false);
  assert.equal(answered(sent, 12, "other"), false);
});

test("the service refuses a missing WP2 configuration, missing launcher or fallback", async () => {
  const { provider } = await import("./provider.mjs");
  const file = join(mkdtempSync(join(tmpdir(), "worker-")), "provider.json");
  assert.throws(() => provider(file), /ENOENT/);
  for (const command of ["/missing/launcher", "opencode", "/bin/opencode"]) {
    writeFileSync(file, JSON.stringify([{ id: "opencode", command, displayName: "Worker" }]));
    assert.throws(() => provider(file));
  }
  assert.equal(
    provider(join(import.meta.dirname, "fixture/provider.json"))[0].command,
    "/usr/bin/false",
  );
});

test("bootstrap waits for settings and the end of the plugin load pass", () => {
  const embedded = ["1ma-auto-updates"];
  const running = { status: "running", hasSettings: true };
  const plugins = new Map([[embedded[0], running]]);
  assert.equal(pluginsReady(plugins, embedded), false);
  plugins.set("provider-acp", { status: "starting" });
  assert.equal(pluginsReady(plugins, embedded), false);
  plugins.set("provider-acp", { status: "running", hasSettings: false });
  assert.equal(pluginsReady(plugins, embedded), false);
  plugins.set("provider-acp", running);
  plugins.set("tasks", { status: "starting" });
  assert.equal(pluginsReady(plugins, embedded), false);
  plugins.set("tasks", { status: "disabled" });
  assert.equal(pluginsReady(plugins, embedded), true);
});

test("the launcher must return ACP version 1 and create a real session without a prompt", async () => {
  const { startSession } = await import("./worker.mjs");
  const calls = [];
  await startSession(async (id, method) => {
    calls.push(method);
    return id === 1 ? { protocolVersion: 1 } : { sessionId: "sentinel" };
  });
  assert.deepEqual(calls, ["initialize", "session/new"]);
  await assert.rejects(startSession(async () => ({ protocolVersion: 2 })));
  await assert.rejects(startSession(async () => ({ protocolVersion: 1, sessionId: "" })));
});
