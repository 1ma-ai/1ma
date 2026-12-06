// Gives one test run its own temporary folder and removes it when the run ends,
// so files that tests leave in os.tmpdir() do not pile up on a shared machine.
//
// Vitest loads this file as `test.globalSetup`; workers inherit TMPDIR from the
// main process. Commands that are not Vitest run through it as a wrapper:
//   node scripts/lib/test-temp-dir.mjs node --test …
// A run that is killed before its end leaves its folder behind. A later run
// removes it once it is older than a day and the process named in its marker
// file is gone; folders without the marker are not ours and stay.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RUN_PREFIX = "1ma-test-run-";
export const MARKER = ".1ma-test-run-owner";
export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const RUN_NAME = /^1ma-test-run-[A-Za-z0-9]{6}$/u;
const VARIABLES = ["TMPDIR", "TMP", "TEMP"];

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function removeStaleRuns(parent, { now = Date.now(), alive = isAlive } = {}) {
  for (const name of readdirSync(parent)) {
    if (!RUN_NAME.test(name)) continue;
    const folder = path.join(parent, name);
    try {
      const owner = Number(readFileSync(path.join(folder, MARKER), "utf8"));
      if (!Number.isSafeInteger(owner) || owner <= 0) continue;
      if (now - statSync(folder).mtimeMs <= STALE_AFTER_MS || alive(owner)) continue;
      removeFolder(folder);
    } catch {
      // Not a run folder of ours, or another run removed it first.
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
  writeFileSync(path.join(folder, MARKER), String(process.pid));
  return { folder, env: Object.fromEntries(VARIABLES.map((name) => [name, folder])) };
}

let current;

// Vitest skips global teardown when Ctrl-C or SIGTERM stops it, but it still
// leaves through process.exit, so the folder also goes on exit.
const removeOnExit = () => {
  if (current !== undefined) removeFolder(current.folder);
};

export function setup() {
  const run = openRun();
  current = { folder: run.folder, saved: VARIABLES.map((name) => [name, process.env[name]]) };
  Object.assign(process.env, run.env);
  process.on("exit", removeOnExit);
}

export function teardown() {
  if (current === undefined) return;
  process.off("exit", removeOnExit);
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
