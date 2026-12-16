import assert from "node:assert/strict";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  EMBEDDED,
  refreshHarnessCatalog,
  registeredNames,
  runtimeFiles,
} from "./embed-plugins.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "1ma-embed-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function tree(registry) {
  const dir = mkdtempSync(path.join(scratch, "bb-"));
  const file = path.join(dir, "apps/server/src/services/plugins/builtin-registry.ts");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, registry);
  return dir;
}

describe("embedding the 1ma plugins", () => {
  test("reads the names the built-in 1ma plugins patch registers from the bb tree", () => {
    const dir = tree(
      `export const ONE_MA_PLUGINS: readonly BundledPluginDefinition[] = [\n  "1ma-brand",\n  "1ma-theme",\n].map((name) => ({ name }));\n`,
    );
    assert.deepEqual(registeredNames(dir), ["1ma-brand", "1ma-theme"]);
  });

  test("refuses a tree without the built-in 1ma plugins patch", () => {
    assert.throws(
      () => registeredNames(tree("export const BUILTIN_PLUGINS = [];\n")),
      /no ONE_MA_PLUGINS/u,
    );
  });

  test("every embedded plugin says which runtime files it needs", () => {
    for (const name of EMBEDDED) {
      const files = runtimeFiles(path.join(import.meta.dirname, "../../plugins", name));
      assert.ok(files.includes("PLUGIN_OVERVIEW.md"), name);
    }
    assert.ok(
      runtimeFiles(path.join(import.meta.dirname, "../../plugins/1ma-brand")).includes("assets"),
    );
    assert.ok(
      runtimeFiles(path.join(import.meta.dirname, "../../plugins/1ma-theme")).includes("themes"),
    );
  });
});

test("the harness catalog uses the prepared SDK text and generator errors stop packaging", () => {
  const dir = tree("");
  const script = path.join(dir, "plugins/bb-harness/scripts/generate-sdk-catalog.mjs");
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(path.join(dir, "description"), "Start a task");
  writeFileSync(
    script,
    'import { readFileSync, writeFileSync } from "node:fs"; writeFileSync("catalog", readFileSync("description"));',
  );
  refreshHarnessCatalog(dir);
  assert.equal(readFileSync(path.join(dir, "catalog"), "utf8"), "Start a task");
  writeFileSync(script, "process.exit(1);");
  assert.throws(() => refreshHarnessCatalog(dir), /generate-sdk-catalog/);
});
