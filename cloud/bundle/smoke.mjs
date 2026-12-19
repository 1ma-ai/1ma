import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { smoke } from "./telegram.mjs";

const [release, home] = process.argv.slice(2);
const { launch } = await import(join(release, "service.mjs"));
mkdirSync(home);
const fixture = join(import.meta.dirname, "fixture/provider.json");
await assert.rejects(launch("bootstrap", home, join(home, "missing.json")), /ENOENT/u);
await launch("bootstrap", home, fixture);
await smoke(release, home, launch, fixture);
