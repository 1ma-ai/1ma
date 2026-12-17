import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export function checkPackage(directory, policy) {
  const builtins = path.join(directory, "server/dist/builtin-plugins");
  const names = readdirSync(builtins, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (const name of names) assert.ok(policy.privatePlugin({ name }), `Unapproved plugin: ${name}`);
  for (const name of [
    "1ma-brand",
    "1ma-theme",
    "provider-acp",
    "provider-claude-code",
    "provider-codex",
    "provider-pi",
    "composer",
    "thread-list",
    "navigation",
  ])
    assert.ok(names.includes(name), `Missing ${name}`);
  assert.ok(
    readFileSync(path.join(directory, "server/dist/start-server.js"), "utf8").includes(
      "x-1ma-edition",
    ),
    "Missing Private server",
  );
}
