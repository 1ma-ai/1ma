import assert from "node:assert/strict";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { json } from "./manifest.mjs";

export const servicePath = join(import.meta.dirname, "bin") + ":/usr/bin:/bin";

export function provider(file) {
  const entry = json(file);
  const agents = Array.isArray(entry) ? entry : [entry];
  assert.equal(agents.length, 1);
  const [agent] = agents;
  assert.equal(agent.id, "opencode");
  assert.ok(agent.displayName?.trim());
  assert.ok(isAbsolute(agent.command));
  assert.notEqual(basename(agent.command), "opencode");
  assert.equal(agent.dialect, undefined);
  assert.ok(statSync(agent.command).isFile());
  accessSync(agent.command, constants.X_OK);
  for (const dir of servicePath.split(":"))
    assert.ok(!existsSync(join(dir, "opencode")), "OpenCode on service PATH");
  return agents;
}
