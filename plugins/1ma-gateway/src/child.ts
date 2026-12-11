import { spawn } from "node:child_process";
import { readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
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
  /** Whether an executable path is one of this child's binaries, of any version. */
  ours: (executable: string) => boolean;
}

/**
 * Any version of the binary `name` kept in `binDir` (`<name>-<version>`),
 * also after the file was replaced while the process ran (the kernel then
 * names it `<name>-<version> (deleted)`, which still matches).
 */
export function ownBinary(binDir: string, name: string): (executable: string) => boolean {
  let folder: string;
  try {
    folder = realpathSync(binDir);
  } catch {
    folder = binDir;
  }
  return (executable) =>
    dirname(executable) === folder && basename(executable).startsWith(`${name}-`);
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
 * executable is one of `ours`. Another process that took the pid is left
 * alone. The file stays until the leftover is gone, so a failed stop is tried
 * again on the next start.
 */
export async function stopLeftover(
  pidFile: string,
  ours: (executable: string) => boolean,
): Promise<boolean> {
  let pid: number;
  try {
    pid = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
  } catch {
    return false;
  }
  let executable: string | null = null;
  if (Number.isInteger(pid) && pid > 1) {
    try {
      executable = readlinkSync(`/proc/${pid}/exe`);
    } catch {}
  }
  if (executable === null || !ours(executable)) {
    rmSync(pidFile, { force: true });
    return false;
  }
  process.kill(pid, "SIGTERM");
  const deadline = Date.now() + STOP_GRACE_MS;
  while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) process.kill(pid, "SIGKILL");
  for (let i = 0; i < 20 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (alive(pid)) throw new Error(`a leftover ${basename(executable)} (pid ${pid}) did not stop`);
  rmSync(pidFile, { force: true });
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
  await stopLeftover(spec.pidFile, spec.ours);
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
