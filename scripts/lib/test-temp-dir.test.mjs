import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";
import { RUN_PREFIX, STALE_AFTER_MS, removeStaleRuns } from "./test-temp-dir.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helper = fileURLToPath(new URL("./test-temp-dir.mjs", import.meta.url));
const vitest = path.join(root, "node_modules/.bin/vitest");
const scratch = mkdtempSync(path.join(tmpdir(), "test-temp-dir-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// Leaves a folder in the temporary directory, as a test that never disposes an
// SDK fake plugin host does.
const leak = `import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
mkdtempSync(join(tmpdir(), "leak-"));
`;

let projects = 0;
function project(files) {
  projects += 1;
  const directory = path.join(scratch, `project-${projects}`);
  const temporary = path.join(directory, "tmp");
  mkdirSync(temporary, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(path.join(directory, name), content);
  }
  // Without NODE_TEST_CONTEXT a nested `node --test` runs its files instead of
  // reporting to this test run.
  const { NODE_TEST_CONTEXT: _, ...env } = process.env;
  const run = (command, args) =>
    spawnSync(command, args, {
      cwd: directory,
      encoding: "utf8",
      env: { ...env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    });
  const left = () => readdirSync(temporary);
  const clear = () => {
    for (const name of left()) rmSync(path.join(temporary, name), { recursive: true });
  };
  return { run, left, clear };
}

const vitestProject = (globalSetup) =>
  project({
    "vitest.config.mjs": `export default ${JSON.stringify({
      test: { globals: true, include: ["leak.test.mjs"], ...(globalSetup ? { globalSetup } : {}) },
    })};\n`,
    "leak.test.mjs": `${leak}test("leaks", () => {});\n`,
  });

describe("a test run leaves nothing in the temporary directory", () => {
  test("Vitest without the global setup keeps what a test leaks", () => {
    const { run, left } = vitestProject();
    const result = run(vitest, ["run"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(left().join(), /^leak-/u);
  });

  test("Vitest with the global setup removes what a test leaks", () => {
    const { run, left } = vitestProject([helper]);
    const result = run(vitest, ["run"]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(left(), []);
  });

  test("a command run through the wrapper removes what a test leaks", () => {
    const { run, left, clear } = project({ "leak.test.mjs": `${leak}import "node:test";\n` });
    const unwrapped = run(process.execPath, ["--test", "leak.test.mjs"]);
    assert.equal(unwrapped.status, 0, unwrapped.stdout + unwrapped.stderr);
    assert.equal(left().length, 1);
    clear();

    const wrapped = run(process.execPath, [helper, process.execPath, "--test", "leak.test.mjs"]);
    assert.equal(wrapped.status, 0, wrapped.stdout + wrapped.stderr);
    assert.deepEqual(left(), []);
  });

  test("the wrapper keeps the exit code of a failing command", () => {
    const { run, left } = project({ "fail.test.mjs": `${leak}throw new Error("red");\n` });
    const result = run(process.execPath, [helper, process.execPath, "--test", "fail.test.mjs"]);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.deepEqual(left(), []);
  });
});

test("folders of runs that ended without cleanup go once they are older than a day", () => {
  const parent = mkdtempSync(path.join(scratch, "parent-"));
  const now = Date.now();
  const make = (name, ageMs) => {
    const folder = path.join(parent, name);
    mkdirSync(folder);
    writeFileSync(path.join(folder, "data.db"), "");
    const time = new Date(now - ageMs);
    utimesSync(folder, time, time);
  };
  make(`${RUN_PREFIX}killed`, STALE_AFTER_MS + 60_000);
  make(`${RUN_PREFIX}running`, STALE_AFTER_MS - 60_000);
  make("someone-else-old", 7 * STALE_AFTER_MS);
  removeStaleRuns(parent, now);
  assert.deepEqual(readdirSync(parent).toSorted(), [`${RUN_PREFIX}running`, "someone-else-old"]);
});

describe("every test command of the repository runs with its own temporary folder", () => {
  const workspace = parse(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  const packages = workspace.packages.flatMap((pattern) =>
    pattern.endsWith("/*")
      ? readdirSync(path.join(root, pattern.slice(0, -2))).map((name) =>
          path.join(root, pattern.slice(0, -2), name),
        )
      : [path.join(root, pattern)],
  );
  const commands = [
    ...packages
      .filter((directory) => existsSync(path.join(directory, "package.json")))
      .map((directory) => {
        const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
        return {
          directory,
          name: `${path.relative(root, directory)} test`,
          command: manifest.scripts?.test,
        };
      })
      .filter(({ command }) => command !== undefined),
    {
      directory: root,
      name: "test:scripts",
      command: JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).scripts[
        "test:scripts"
      ],
    },
  ];

  test("the workspace has test commands to check", () => {
    assert.ok(commands.length >= 10, commands.map(({ name }) => name).join(", "));
  });

  for (const { directory, name, command } of commands) {
    test(name, async () => {
      if (command.startsWith("vitest ")) {
        const configName = /--config\s+(\S+)/u.exec(command)?.[1] ?? "vitest.config.ts";
        const { default: config } = await import(
          pathToFileURL(path.join(directory, configName)).href
        );
        const setups = [config.test?.globalSetup ?? []].flat();
        assert.ok(
          setups.some((entry) => path.resolve(directory, entry) === helper),
          `${configName} must list ${path.relative(directory, helper)} in test.globalSetup`,
        );
      } else {
        const [node, wrapper] = command.split(/\s+/u);
        assert.equal(node, "node", command);
        assert.equal(path.resolve(directory, wrapper), helper, command);
      }
    });
  }
});
