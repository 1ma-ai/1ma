// Gives one test run its own temporary folder and removes it when the run ends,
// so files that tests leave in os.tmpdir() do not pile up on a shared machine.
//
// Vitest loads this file as `test.globalSetup`; workers inherit TMPDIR from the
// main process. Commands that are not Vitest run through it as a wrapper:
//   node scripts/lib/test-temp-dir.mjs node --test …
// A run that is killed before its end leaves its folder behind; the next run
// removes such folders once they are older than a day, which no live run is.
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RUN_PREFIX = "1ma-test-run-";
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const VARIABLES = ["TMPDIR", "TMP", "TEMP"];

export function removeStaleRuns(parent, now = Date.now()) {
  for (const name of readdirSync(parent)) {
    if (!name.startsWith(RUN_PREFIX)) continue;
    const folder = path.join(parent, name);
    try {
      if (now - statSync(folder).mtimeMs > STALE_AFTER_MS) removeFolder(folder);
    } catch {
      // Another run removed it first.
    }
  }
}

function removeFolder(folder) {
  try {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    console.warn(`Could not remove the test temporary folder ${folder}: ${error.message}`);
  }
}

export function openRun() {
  const parent = tmpdir();
  removeStaleRuns(parent);
  const folder = mkdtempSync(path.join(parent, RUN_PREFIX));
  return { folder, env: Object.fromEntries(VARIABLES.map((name) => [name, folder])) };
}

let current;

export function setup() {
  const run = openRun();
  current = { folder: run.folder, saved: VARIABLES.map((name) => [name, process.env[name]]) };
  Object.assign(process.env, run.env);
}

export function teardown() {
  if (current === undefined) return;
  for (const [name, value] of current.saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeFolder(current.folder);
  current = undefined;
}

function wrap([command, ...args]) {
  if (command === undefined) {
    console.error("Usage: node scripts/lib/test-temp-dir.mjs <command> [args...]");
    process.exit(64);
  }
  const run = openRun();
  const child = spawn(command, args, { stdio: "inherit", env: { ...process.env, ...run.env } });
  const forward = (signal) => child.kill(signal);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, forward);
  child.on("error", (error) => {
    console.error(`Could not start ${command}: ${error.message}`);
    removeFolder(run.folder);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    removeFolder(run.folder);
    process.exit(code ?? 128 + (constants.signals[signal] ?? 0));
  });
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  wrap(process.argv.slice(2));
}
