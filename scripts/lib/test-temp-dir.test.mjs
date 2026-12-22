import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { testCommands, withoutOwnTempDir } from "./test-commands.mjs";
import { MARKER, RUN_PREFIX, STALE_AFTER_MS, removeStaleRuns } from "./test-temp-dir.mjs";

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
  const start = (command, args) =>
    spawn(command, args, {
      cwd: directory,
      stdio: "ignore",
      env: { ...env, TMPDIR: temporary, TMP: temporary, TEMP: temporary },
    });
  const left = () => readdirSync(temporary);
  const clear = () => {
    for (const name of left()) rmSync(path.join(temporary, name), { recursive: true });
  };
  const leaked = () =>
    left().some((name) =>
      readdirSync(path.join(temporary, name)).some((entry) => entry.startsWith("leak-")),
    );
  return { run, start, left, clear, leaked };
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

  for (const signal of ["SIGINT", "SIGTERM"]) {
    test(`Vitest stopped with ${signal} removes what a test leaks`, async () => {
      const { start, left, leaked } = project({
        "vitest.config.mjs": `export default ${JSON.stringify({
          test: { globals: true, include: ["wait.test.mjs"], globalSetup: [helper] },
        })};\n`,
        "wait.test.mjs": `${leak}test("waits", () => new Promise((resolve) => setTimeout(resolve, 60_000)), 120_000);\n`,
      });
      const child = start(vitest, ["run"]);
      const exited = new Promise((resolve) => child.on("exit", resolve));
      for (let waited = 0; !leaked(); waited += 100) {
        assert.ok(waited < 60_000, "the test never started");
        await delay(100);
      }
      child.kill(signal);
      await exited;
      // Vitest itself leaves its own module cache folder when stopped by a signal.
      const ours = left().filter((name) => name.startsWith(RUN_PREFIX) || name.startsWith("leak-"));
      assert.deepEqual(ours, []);
    });
  }
});

test("a later run removes only folders of runs that are over a day old and gone", () => {
  const parent = mkdtempSync(path.join(scratch, "parent-"));
  const now = Date.now();
  const [dead, live] = [111, 222];
  const make = (name, { ageMs, owner }) => {
    const folder = path.join(parent, name);
    mkdirSync(folder);
    writeFileSync(path.join(folder, "data.db"), "");
    if (owner !== undefined) writeFileSync(path.join(folder, MARKER), String(owner));
    const time = new Date(now - ageMs);
    utimesSync(folder, time, time);
  };
  const old = STALE_AFTER_MS + 60_000;
  make(`${RUN_PREFIX}killed`, { ageMs: old, owner: dead });
  make(`${RUN_PREFIX}recent`, { ageMs: STALE_AFTER_MS - 60_000, owner: dead });
  make(`${RUN_PREFIX}watchs`, { ageMs: old, owner: live });
  make(`${RUN_PREFIX}nomark`, { ageMs: old });
  make(`${RUN_PREFIX}manual-backup`, { ageMs: old, owner: dead });
  make("someone-else-old", { ageMs: 7 * STALE_AFTER_MS, owner: dead });
  removeStaleRuns(parent, { now, alive: (pid) => pid === live });
  assert.deepEqual(readdirSync(parent).toSorted(), [
    `${RUN_PREFIX}manual-backup`,
    `${RUN_PREFIX}nomark`,
    `${RUN_PREFIX}recent`,
    `${RUN_PREFIX}watchs`,
    "someone-else-old",
  ]);
});

describe("every test command of the repository runs with its own temporary folder", () => {
  const commands = testCommands(root);

  test("the workspace has test commands to check", () => {
    assert.ok(commands.length >= 10, commands.map(({ name }) => name).join(", "));
    assert.ok(commands.some(({ name }) => name === "test:scripts"));
  });

  for (const item of commands) {
    test(item.name, async () => assert.equal(await withoutOwnTempDir(item), null));
  }

  test("a command that does not use the helper is named, also in another repository", async () => {
    const other = mkdtempSync(path.join(scratch, "other-"));
    const write = (file, text) => {
      mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
      writeFileSync(path.join(other, file), text);
    };
    write("pnpm-workspace.yaml", 'packages: ["plugins/*"]\n');
    write(
      "package.json",
      JSON.stringify({ scripts: { "test:scripts": `node ${helper} node --test` } }),
    );
    write("plugins/bare/package.json", JSON.stringify({ scripts: { test: "node --test" } }));
    write("plugins/plain/package.json", JSON.stringify({ scripts: { test: "vitest run" } }));
    write("plugins/plain/vitest.config.ts", "export default { test: {} };\n");
    write("plugins/quiet/package.json", "{}");
    const wrong = [];
    for (const item of testCommands(other)) {
      if ((await withoutOwnTempDir(item)) !== null) wrong.push(item.name);
    }
    assert.deepEqual(wrong.toSorted(), ["plugins/bare test", "plugins/plain test"]);
  });
});
