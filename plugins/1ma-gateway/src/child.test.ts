import { execFileSync, spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ownBinary, runChild, stopLeftover, type ChildSpec } from "./child.js";

const SLEEP = realpathSync(
  execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim(),
);
const started: number[] = [];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

afterEach(() => {
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

const isSleep = (executable: string) => executable === SLEEP;

function leftover(command = SLEEP, args = ["60"]): number {
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.unref();
  started.push(child.pid!);
  return child.pid!;
}

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  return check();
};

const exe = (pid: number) => {
  try {
    return readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return null;
  }
};

// The leftover is up and running `file`, so a check after it sees a live process.
async function runs(pid: number, file: string) {
  expect(
    await waitFor(() => exe(pid) === file),
    `pid ${pid}: ${exe(pid)}, alive ${alive(pid)}`,
  ).toBe(true);
}

function spec(args: string[]): ChildSpec {
  const work = mkdtempSync(join(tmpdir(), "child-"));
  return {
    name: "sleeper",
    command: SLEEP,
    args,
    cwd: work,
    env: {},
    pidFile: join(work, "pid"),
    ours: isSleep,
  };
}

it("stops a child a dead run left behind", async () => {
  const pid = leftover();
  await runs(pid, SLEEP);
  const { pidFile } = spec([]);
  writeFileSync(pidFile, String(pid));
  expect(await stopLeftover(pidFile, isSleep)).toBe(true);
  expect(await waitFor(() => !alive(pid))).toBe(true);
  expect(existsSync(pidFile)).toBe(false);
});

it("leaves alone another program that holds the recorded pid", async () => {
  const pid = leftover();
  await runs(pid, SLEEP);
  const { pidFile } = spec([]);
  writeFileSync(pidFile, String(pid));
  expect(await stopLeftover(pidFile, (executable) => executable === "/usr/local/bin/caddy")).toBe(
    false,
  );
  expect(alive(pid)).toBe(true);
});

// Copies of node stand in for earlier versions: a program that runs the same
// under any file name (the system's sleep need not).
it("stops an earlier version of its own binary, also one whose file is gone, and nothing else", async () => {
  const bin = join(mkdtempSync(join(tmpdir(), "plugin-")), "bin");
  mkdirSync(bin);
  const older = join(bin, "sleeper-1.0");
  const removed = join(bin, "sleeper-0.9");
  copyFileSync(process.execPath, older);
  copyFileSync(process.execPath, removed);
  const idle = ["-e", "setTimeout(() => {}, 60_000)"];
  const ours = ownBinary(bin, "sleeper");
  const stranger = leftover();
  const previous = leftover(older, idle);
  const vanished = leftover(removed, idle);
  await runs(stranger, SLEEP);
  await runs(previous, realpathSync(older));
  await runs(vanished, realpathSync(removed));
  rmSync(removed);
  for (const [name, pid, stopped] of [
    ["previous version", previous, true],
    ["unlinked version", vanished, true],
    ["stranger", stranger, false],
  ] as const) {
    const { pidFile } = spec([]);
    writeFileSync(pidFile, String(pid));
    expect(await stopLeftover(pidFile, ours), `${name}: ${exe(pid)}`).toBe(stopped);
    expect(alive(pid), name).toBe(!stopped);
    expect(existsSync(pidFile), name).toBe(false);
  }
}, 30_000);

it("stops the child and resolves when the service is stopped", async () => {
  const s = spec(["60"]);
  const controller = new AbortController();
  const run = runChild(s, controller.signal, () => {});
  expect(await waitFor(() => existsSync(s.pidFile))).toBe(true);
  const pid = Number(readFileSync(s.pidFile, "utf8"));
  started.push(pid);
  controller.abort();
  await expect(run).resolves.toBeUndefined();
  expect(alive(pid)).toBe(false);
  expect(existsSync(s.pidFile)).toBe(false);
});

it("rejects when the child exits by itself, so the service restarts it", async () => {
  const s = spec(["0.05"]);
  await expect(runChild(s, new AbortController().signal, () => {})).rejects.toThrow(
    /sleeper exited \(code 0\)/u,
  );
  expect(existsSync(s.pidFile)).toBe(false);
});

it("replaces the child a dead run left behind before starting its own", async () => {
  const old = leftover();
  const s = spec(["60"]);
  writeFileSync(s.pidFile, String(old));
  const controller = new AbortController();
  const run = runChild(s, controller.signal, () => {});
  expect(
    await waitFor(() => existsSync(s.pidFile) && readFileSync(s.pidFile, "utf8") !== String(old)),
  ).toBe(true);
  expect(alive(old)).toBe(false);
  controller.abort();
  await run;
});
