import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

// bb 0.52 has no route discovery API. Count registration sites in the packed
// entry points as a drift alarm. Expand loops and helpers below for live checks.
export const registrations = {
  "account-pool": 7,
  docs: 1,
  tasks: 3,
  mcp: 1,
  "mcp-gateway": 5,
  "1ma-brand": 2,
  "1ma-bots": 3,
};
const inactive = {
  "account-pool": [
    "POST /v1/messages",
    "POST /v1/messages/count_tokens",
    "POST /v1/responses",
    "POST /v1/images/generations",
    "POST /v1/images/edits",
    "POST /v1/alpha/search",
    "GET /claude/v1/models",
    "GET /v1/models",
    "GET /availability",
    "GET /retry-availability",
    "HEAD /api/hello",
  ],
  "bb--mcp": ["POST /mcp", "GET /mcp", "DELETE /mcp"],
  "bb--mcp-gateway": [
    "POST /mcp",
    "GET /mcp",
    "DELETE /mcp",
    "GET /oauth/callback",
    "GET /oauth/client.json",
  ],
  "simple-notes": [
    "list",
    "read",
    "write",
    "mkdir",
    "move",
    "remove",
    "sync/snapshot",
    "sync/apply",
  ].map((name) => "POST /" + name),
  tasks: ["POST /attachments/upload", "GET /attachments/download", "DELETE /attachments/delete"],
};
export const disabled = [
  ...Object.keys(inactive),
  "bb--tailscale",
  "bb--harness",
  "provider-claude-code",
  "provider-codex",
  "provider-pi",
];
const brand = [
  "wordmark.svg",
  "icon.svg",
  "favicon-16.png",
  "favicon-32.png",
  "app-icon-192.png",
  "app-icon-512.png",
  "app-icon-192-maskable.png",
  "app-icon-512-maskable.png",
  "apple-touch-icon.png",
  "manifest.webmanifest",
];

export const routes = [
  { method: "GET", path: "/api/v1/threads", status: 401 },
  { method: "GET", path: "/ws", status: 401 },
  ...Object.entries(inactive).flatMap(([plugin, entries]) =>
    entries.map((entry) => {
      const [method, path] = entry.split(" ");
      return { method, path: "/api/v1/plugins/" + plugin + "/http" + path, plugin };
    }),
  ),
  ...brand.map((file) => ({
    method: "GET",
    path: "/api/v1/plugins/1ma-brand/http/" + file,
    file,
    status: 200,
  })),
  { method: "GET", path: "/api/v1/plugins/1ma-bots/http/hooks", status: 405, empty: true },
  { method: "POST", path: "/api/v1/plugins/1ma-bots/http/hooks", status: 404, empty: true },
  { method: "GET", path: "/api/v1/plugins/1ma-bots/http/slack", status: 404, empty: true },
];

export function pluginsReady(plugins, embedded) {
  // bb starts plugins one at a time in id order. All 1ma plugins may be
  // running before the provider has registered its settings.
  return (
    embedded.every((id) => plugins.get(id)?.status === "running") &&
    ["provider-acp", "1ma-auto-updates"].every((id) => {
      const plugin = plugins.get(id);
      return plugin?.status === "running" && plugin.hasSettings;
    }) &&
    !Array.from(plugins.values()).some((plugin) => plugin.status === "starting")
  );
}

export function checkPolicy(config, app, values) {
  assert.equal(config.experiments.serverRoutes, true);
  assert.equal(config.requireSignIn, true);
  assert.equal(config.generalSettings.idleProviderSessionTimeoutMinutes, 5);
  assert.equal(config.generalSettings.localNetworkEnabled, false);
  assert.equal(config.generalSettings.machineServerUrl, null);
  assert.deepEqual(config.routes, []);
  assert.equal(config.experiments.pluginUpdates, false);
  assert.equal(config.experiments.mcpGateway, false);
  assert.deepEqual(app.support, { kind: "unsupported", reason: "unmanaged" });
  assert.equal(app.autoUpdate, false);
  assert.equal(app.scheduled, null);
  assert.deepEqual(values, { providers: false, plugins: false, otherPlugins: false });
}

export async function checkResponse(route, response) {
  assert.equal(
    response.status,
    route.status,
    route.method + " " + route.path + " HTTP " + response.status,
  );
  if (route.empty) assert.equal((await response.arrayBuffer()).byteLength, 0);
  if (route.file === "manifest.webmanifest") {
    const manifest = await response.json();
    assert.deepEqual(manifest, {
      name: "1ma",
      short_name: "1ma",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: "#000000",
      theme_color: "#ffffff",
      icons: ["", "-maskable"].flatMap((suffix) =>
        [192, 512].map((size) => ({
          src: "/api/v1/plugins/1ma-brand/http/app-icon-" + size + suffix + ".png",
          sizes: size + "x" + size,
          type: "image/png",
          purpose: suffix ? "maskable" : "any",
        })),
      ),
    });
  } else if (route.file) {
    const file = join(
      import.meta.dirname,
      "node_modules/bb-app/server/dist/builtin-plugins/1ma-brand/assets",
      route.file,
    );
    assert.ok(readFileSync(file).equals(Buffer.from(await response.arrayBuffer())), route.file);
  }
  if (!response.bodyUsed) await response.body?.cancel();
}

export function socketStatus(url) {
  return new Promise((resolve, reject) => {
    const req = request(url + "/ws", {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
    });
    req.once("response", (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode);
    });
    req.once("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("WebSocket timeout")));
    req.end();
  });
}

export async function checkRoutes(url, plugins) {
  for (const route of routes) {
    let status = route.status;
    if (route.plugin) {
      const row = plugins.get(route.plugin);
      if (row) assert.equal(row.status, "disabled", route.plugin);
      status = row ? 503 : 404;
    }
    const response =
      route.path === "/ws"
        ? { status: await socketStatus(url) }
        : await fetch(url + route.path, {
            method: route.method,
            redirect: "manual",
            signal: AbortSignal.timeout(5000),
          });
    await checkResponse({ ...route, status }, response);
    console.log(route.method, route.path, status);
  }
}
