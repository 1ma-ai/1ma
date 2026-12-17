import { exerciseTask } from "./private-task.mjs";
// Actions only. Run after unpacking the actual distribution into an offline namespace.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { once } from "node:events";
import path from "node:path";
import { checkPackage } from "./private-package.mjs";
import { delay, pluginsRunning, startServer } from "./test-server.mjs";

const root = path.resolve(process.argv[2]);
const policy = await import(path.resolve(process.argv[3], "apps/server/src/private-edition.ts"));
checkPackage(path.join(root, "node_modules/bb-app"), policy);
const { isPublisherUrl } = await import(
  path.resolve(process.argv[3], "apps/app/src/lib/private-destination.ts")
);
for (const url of [
  "https://hooks.1ma.ai/h",
  "https://getbb.app/",
  "https://github.com/get-bb/bb",
  "https://github.com/1ma-ai/1ma",
])
  assert.ok(isPublisherUrl(url), url);
assert.ok(!isPublisherUrl("https://models.example.org/"));
const attempts = [];
const capture = createServer((req, res) => {
  attempts.push(req.url);
  res.writeHead(404).end();
});
capture.listen(0, "127.0.0.1");
await once(capture, "listening");
const url = `http://127.0.0.1:${capture.address().port}`;
const data = mkdtempSync(path.join(tmpdir(), "private-check-"));
let server;
try {
  server = await startServer({ bin: (name) => path.join(root, "node_modules/.bin", name) }, data, {
    BB_TELEMETRY: "true",
    BB_TELEMETRY_URL: url + "/events",
    BB_MARKETPLACE_URL: url + "/plugins",
  });
  const plugins = await pluginsRunning(server, [
    "1ma-brand",
    "1ma-theme",
    "provider-acp",
    "provider-codex",
    "provider-claude-code",
    "bb--composer",
    "1ma-sidebar",
    "1ma-bots",
    "navigation",
  ]);
  for (const id of ["1ma-auto-updates", "push-notifications", "connect", "bb-ai", "bb-account"])
    assert.ok(!plugins.has(id), id);
  for (const id of ["github", "browser-automation", "bb--mcp-gateway", "1ma-superagent"]) {
    assert.ok(plugins.has(id), id);
    assert.equal(plugins.get(id).enabled, false, id);
  }
  const response = await server.get("/");
  assert.equal(response.headers.get("x-1ma-edition"), "private");
  assert.equal(response.headers.get("content-security-policy"), policy.privateCsp);
  const read = async (route) => (await server.get("/api/v1/system/" + route)).json();
  const config = await read("config");
  assert.deepEqual(config.localHelperPorts, []);
  assert.equal(config.voiceTranscriptionEnabled, false);
  assert.equal(config.generalSettings.telemetryEnabled, false);
  assert.equal((await read("version?force=true")).latestVersion, null);
  assert.equal((await read("mobile-app-releases")).android, null);
  await Promise.all(
    ["marketplaces/refresh", "plugin-catalog/install"].map(async (resource) => {
      const r = await fetch(server.base + "/api/v1/" + resource, { method: "POST" });
      assert.equal(r.status, 404, resource);
    }),
  );
  await exerciseTask(server.base, data, root, process.argv[4]);
  await delay(2000);
} finally {
  await server?.stop();
  capture.close();
  rmSync(data, { recursive: true, force: true });
}
assert.deepEqual(attempts, []);
