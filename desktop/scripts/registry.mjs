import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REGISTRY_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../registry/r",
);
export const SCAFFOLD = "packages/templates/src/plugin-scaffold.ts";
export const SCAFFOLD_TEST = "packages/templates/test/plugin-scaffold.test.ts";
const GENERATED = "packages/plugin-registry/r";

const URL_FROM =
  "`https://raw.githubusercontent.com/get-bb/bb/${registryRef(bbVersion)}/packages/plugin-registry/r/{name}.json`";
const URL_TO =
  "`https://raw.githubusercontent.com/1ma-ai/1ma/${registryRef(bbVersion)}/desktop/registry/r/{name}.json`";
const REF_FROM = 'return bbVersion === "0.0.0" ? "main" : `desktop-v${bbVersion}`;';
const refTo = (commit) => `return bbVersion === "0.0.0" ? "main" : "${commit}";`;
const TEST_URL_FROM =
  '"https://raw.githubusercontent.com/get-bb/bb/desktop-v0.9.0/packages/plugin-registry/r/{name}.json"';
const testUrlTo = (commit) =>
  `"https://raw.githubusercontent.com/1ma-ai/1ma/${commit}/desktop/registry/r/{name}.json"`;

function replaceOnce(text, from, to) {
  const at = text.indexOf(from);
  if (at === -1 || text.indexOf(from, at + 1) !== -1) return null;
  return text.slice(0, at) + to + text.slice(at + from.length);
}

export function pinRegistry(tree, commit) {
  if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`the registry is pinned to a full 1ma commit, not ${JSON.stringify(commit)}`);
  }
  const file = path.join(tree, SCAFFOLD);
  const source = readFileSync(file, "utf8");
  const url = replaceOnce(source, URL_FROM, URL_TO);
  const pinned = url === null ? null : replaceOnce(url, REF_FROM, refTo(commit));
  if (pinned === null) {
    throw new Error(
      `bb's ${SCAFFOLD} no longer names its component registry as desktop/scripts/registry.mjs expects; point the new registry URL at 1ma's desktop/registry/r there`,
    );
  }
  const testFile = path.join(tree, SCAFFOLD_TEST);
  const tested = replaceOnce(readFileSync(testFile, "utf8"), TEST_URL_FROM, testUrlTo(commit));
  if (tested === null) {
    throw new Error(
      `bb's ${SCAFFOLD_TEST} no longer expects the registry URL desktop/scripts/registry.mjs pins; update the expected URL there`,
    );
  }
  writeFileSync(file, pinned);
  writeFileSync(testFile, tested);
}

const listing = (dir) =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .toSorted();

export function checkRegistry(tree, { dir = REGISTRY_DIR, update = false } = {}) {
  const generated = path.join(tree, GENERATED);
  if (!existsSync(generated)) {
    throw new Error(`bb no longer generates ${GENERATED}; update desktop/scripts/registry.mjs`);
  }
  if (update) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(generated, dir, { recursive: true });
    return;
  }
  const ours = new Set(existsSync(dir) ? listing(dir) : []);
  const theirs = listing(generated);
  const lines = [];
  for (const name of theirs) {
    if (!ours.has(name)) lines.push(`+ ${name}`);
    else if (
      readFileSync(path.join(dir, name), "utf8") !==
      readFileSync(path.join(generated, name), "utf8")
    ) {
      lines.push(`~ ${name}`);
    }
  }
  for (const name of ours) if (!theirs.includes(name)) lines.push(`- ${name}`);
  if (lines.length === 0) return;
  throw new Error(
    `The plugin component registry no longer matches desktop/registry/r (${lines.length} components):\n${lines.slice(0, 60).join("\n")}\nRerun prepare with --update-registry-lock and commit desktop/registry/r.`,
  );
}
