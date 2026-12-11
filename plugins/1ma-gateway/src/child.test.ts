import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { runChild, stopLeftover, type ChildSpec } from "./child.js";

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

function leftover(): number {
  const child = spawn(SLEEP, ["60"], { detached: true, stdio: "ignore" });
  child.unref();
  started.push(child.pid!);
  return child.pid!;
}

const waitFor = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 50));
  return check();
};

function spec(args: string[]): ChildSpec {
  const work = mkdtempSync(join(tmpdir(), "child-"));
  return { name: "sleeper", command: SLEEP, args, cwd: work, env: {}, pidFile: join(work, "pid") };
}

it("stops a child a dead run left behind", async () => {
  const pid = leftover();
  const { pidFile } = spec([]);
  writeFileSync(pidFile, String(pid));
  expect(await stopLeftover(pidFile, SLEEP)).toBe(true);
  expect(await waitFor(() => !alive(pid))).toBe(true);
  expect(existsSync(pidFile)).toBe(false);
});

it("leaves alone another program that holds the recorded pid", async () => {
  const pid = leftover();
  const { pidFile } = spec([]);
  writeFileSync(pidFile, String(pid));
  expect(await stopLeftover(pidFile, "/usr/local/bin/caddy-not-this")).toBe(false);
  expect(alive(pid)).toBe(true);
});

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
