import { spawn } from "node:child_process";
import { readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

export const STOP_GRACE_MS = 5_000;
const LINE_MAX = 500;

export interface ChildSpec {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Holds the pid while the child runs, so a later run can stop one left behind. */
  pidFile: string;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Stops a child a dead run left behind: the pid in the file, only while its
 * executable is `command`. Another process that took the pid is left alone.
 */
export async function stopLeftover(pidFile: string, command: string): Promise<boolean> {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
  } catch {
    return false;
  }
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 1) return false;
  let executable: string;
  try {
    executable = readlinkSync(`/proc/${pid}/exe`);
  } catch {
    return false;
  }
  if (executable !== command) return false;
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) process.kill(pid, "SIGKILL");
  return true;
}

/**
 * Runs the child until `signal` aborts (then stops it and resolves) or until
 * it exits by itself (then rejects, so the caller's service restarts it).
 */
export async function runChild(
  spec: ChildSpec,
  signal: AbortSignal,
  onLine: (line: string) => void,
): Promise<void> {
  await stopLeftover(spec.pidFile, spec.command);
  if (signal.aborted) return;
  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid !== undefined) writeFileSync(spec.pidFile, String(child.pid), { mode: 0o600 });
  for (const stream of [child.stdout, child.stderr])
    createInterface({ input: stream }).on("line", (line) => onLine(line.slice(0, LINE_MAX)));

  let kill: NodeJS.Timeout | undefined;
  const stop = () => {
    child.kill("SIGTERM");
    kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, killedBy) => {
        if (signal.aborted) resolve();
        else reject(new Error(`${spec.name} exited (${killedBy ?? `code ${code}`})`));
      });
    });
  } finally {
    signal.removeEventListener("abort", stop);
    clearTimeout(kill);
    rmSync(spec.pidFile, { force: true });
  }
}
