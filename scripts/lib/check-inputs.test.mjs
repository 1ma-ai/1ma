import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../../", import.meta.url));

test("brand checks compare changed files by pixel and skip decoding identical files", () => {
  execFileSync("python3", ["-I", "scripts/brand/test_make_icons.py"], { cwd: root });
});

test("plugins keep independent typecheck state outside their sources", () => {
  for (const plugin of ["1ma-bots", "1ma-brand"]) {
    const directory = path.join(root, "plugins", plugin);
    const config = ts.getParsedCommandLineOfConfigFile(
      path.join(directory, "tsconfig.json"),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (error) => assert.fail(String(error.messageText)),
      },
    );
    assert.equal(config.options.incremental, true);
    assert.equal(config.options.noEmit, true);
    assert.equal(
      path.resolve(config.options.tsBuildInfoFile),
      path.join(directory, "node_modules/.cache/typecheck.tsbuildinfo"),
    );
  }
});
