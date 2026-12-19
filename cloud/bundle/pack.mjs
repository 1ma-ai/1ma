import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, inventory, json } from "./manifest.mjs";
import { registrations } from "./policy.mjs";

const [root, provenance, tarball, opencode, checksum, executable] = process.argv.slice(2);
const { oneMaCommit: source, upstream, version, patches } = json(provenance);
assert.equal(source, process.env.GITHUB_SHA);
assert.deepEqual(upstream, json("../../desktop/upstream.json"));
const server = join(root, "node_modules/bb-app");
assert.equal(json(join(server, "package.json")).version, version);
const plugins = {};
const found = {};
const dir = join(server, "server/dist/builtin-plugins");
for (const name of readdirSync(dir)) {
  const pkg = join(dir, name, "package.json");
  if (!existsSync(pkg)) continue;
  plugins[name] = json(pkg).version;
  const entry = join(dir, name, "dist/server.js");
  if (!existsSync(entry)) continue;
  const calls = readFileSync(entry, "utf8").match(/\.http\.(?:route|experimental_websocket)\(/giu);
  if (calls) found[name] = calls.length;
}
assert.deepEqual(found, registrations, "review the plugin route inventory for this build");
const embedded = json("../../desktop/embedded-plugins.json");
for (const name of embedded)
  assert.equal(plugins[name], json("../../plugins/" + name + "/package.json").version);
const patchTree = execFileSync("git", ["rev-parse", "HEAD:desktop/patches"], {
  encoding: "utf8",
}).trim();
const manifest = {
  source,
  bb: upstream.tag,
  upstream: upstream.commit,
  patchTree,
  patches,
  version,
  serverSha256: digest(readFileSync(tarball)),
  plugins,
  embedded,
  node: process.version,
  opencode,
  opencodeArchiveSha256: checksum,
  opencodeSha256: digest(readFileSync(executable)),
  files: inventory(root),
};
writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
