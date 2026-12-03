import { execFile, spawn } from "node:child_process";
import { mkdir, open, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  RELEASE_LOG_TAIL_BYTES,
  type ReleaseCommandState,
  type ReleaseCommandStatusInput,
  type ReleaseStartCommandInput,
} from "../host-contract.js";
import { attemptDir, errorCode, readJsonFile, writeJsonAtomic } from "./host-files.js";

const CLAIM_GRACE_MS = 10_000;
const KILL_GRACE_MS = 5_000;

const WRAPPER = `
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const job = JSON.parse(process.argv[1]);
const env = { ...process.env };
if (job.unsetElectron) delete env.ELECTRON_RUN_AS_NODE;
let done = false;
let timedOut = false;
const finish = (exitCode, signal) => {
  if (done) return;
  done = true;
  const temp = job.result + "." + process.pid + ".tmp";
  fs.writeFileSync(temp, JSON.stringify({ exitCode, signal, finishedAt: Date.now() }));
  fs.renameSync(temp, job.result);
  process.exit(0);
};
const kill = (pid, signal) => {
  try {
    process.kill(-pid, signal);
  } catch {}
};
process.on("SIGHUP", () => {});
const child = spawn(job.argv[0], job.argv.slice(1), {
  cwd: job.cwd,
  env,
  stdio: "inherit",
  detached: true,
});
child.on("error", (error) => {
  process.stderr.write(String(error) + "\\n");
  finish(null, "spawn_error");
});
const timer = setTimeout(() => {
  timedOut = true;
  kill(child.pid, "SIGTERM");
  setTimeout(() => kill(child.pid, "SIGKILL"), job.killGraceMs).unref();
}, job.timeoutMs);
child.on("exit", (code, signal) => {
  clearTimeout(timer);
  if (timedOut) kill(child.pid, "SIGKILL");
  finish(code, timedOut ? "timeout" : signal);
});
`;

const pidRecord = z.union([
  z.object({ pid: z.null(), claimedAt: z.number() }).strict(),
  z.object({ pid: z.number().int().positive(), start: z.string() }).strict(),
]);
const resultRecord = z
  .object({
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    finishedAt: z.number(),
  })
  .strict();

interface CommandFiles {
  dir: string;
  log: string;
  pid: string;
  result: string;
}

function commandFiles(dataDir: string, input: ReleaseCommandStatusInput): CommandFiles {
  const dir = attemptDir(dataDir, input.targetId, input.attemptId);
  const run = input.run ?? 0;
  const base = run === 0 ? input.step : `${input.step}.${run}`;
  return {
    dir,
    log: join(dir, `${base}.log`),
    pid: join(dir, `${base}.pid`),
    result: join(dir, `${base}.result.json`),
  };
}

export function printable(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x1b && text[index + 1] === "[") {
      index += 2;
      while (index < text.length && !/[@-~]/.test(text[index]!)) index++;
      continue;
    }
    if (code === 0x0a || code === 0x09) out += text[index];
    else if (code >= 0x20 && (code < 0x7f || code > 0x9f)) out += text[index];
  }
  return out;
}

async function logTail(path: string): Promise<string> {
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return "";
    throw error;
  }
  try {
    const { size } = await file.stat();
    const start = Math.max(0, size - RELEASE_LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    await file.read(buffer, 0, buffer.length, start);
    return printable(buffer.toString("utf8"));
  } finally {
    await file.close();
  }
}

function processStart(pid: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      { timeout: 5_000, env: { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" } },
      (error, stdout) => resolve(error ? null : stdout.trim() || null),
    );
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
}

async function readResult(path: string) {
  const raw = await readJsonFile(path).catch(() => null);
  if (raw === undefined) return null;
  const parsed = resultRecord.safeParse(raw);
  if (!parsed.success) return { status: "lost" } as const;
  const { exitCode, signal } = parsed.data;
  return { status: "finished", exitCode, signal } as const;
}

async function commandState(files: CommandFiles): Promise<ReleaseCommandState> {
  const state = await commandStatus(files);
  return { ...state, tail: await logTail(files.log) };
}

type CommandStatus = DistributiveOmit<ReleaseCommandState, "tail">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

async function commandStatus(files: CommandFiles): Promise<CommandStatus> {
  const finished = await readResult(files.result);
  if (finished) return finished;
  const raw = await readJsonFile(files.pid).catch(() => null);
  if (raw === undefined) return { status: "absent" };
  const parsed = pidRecord.safeParse(raw);
  if (!parsed.success) return { status: "lost" };
  const pid = parsed.data;
  if (pid.pid === null) {
    return Date.now() - pid.claimedAt < CLAIM_GRACE_MS ? { status: "running" } : { status: "lost" };
  }
  if (alive(pid.pid) && (await processStart(pid.pid)) === pid.start) return { status: "running" };
  return (await readResult(files.result)) ?? { status: "lost" };
}

export async function releaseCommandStatus(
  dataDir: string,
  input: ReleaseCommandStatusInput,
): Promise<ReleaseCommandState> {
  return commandState(commandFiles(dataDir, input));
}

export async function releaseStartCommand(
  dataDir: string,
  input: ReleaseStartCommandInput,
): Promise<ReleaseCommandState> {
  const files = commandFiles(dataDir, input);
  await mkdir(files.dir, { recursive: true });
  const existing = await commandState(files);
  if (existing.status !== "absent") return existing;
  try {
    await writeJsonAtomic(files.pid, { pid: null, claimedAt: Date.now() }, { exclusive: true });
  } catch (error) {
    if (errorCode(error) === "EEXIST") return commandState(files);
    throw error;
  }
  if (!(await stat(input.cwd).catch(() => null))?.isDirectory()) {
    await writeJsonAtomic(files.result, {
      exitCode: null,
      signal: "spawn_error",
      finishedAt: Date.now(),
    });
    return commandState(files);
  }
  const electron = process.versions.electron !== undefined;
  const job = {
    argv: input.argv,
    cwd: input.cwd,
    result: files.result,
    timeoutMs: input.timeoutMs,
    killGraceMs: KILL_GRACE_MS,
    unsetElectron: electron && process.env.ELECTRON_RUN_AS_NODE === undefined,
  };
  const log = await open(files.log, "a");
  try {
    const child = spawn(process.execPath, ["-e", WRAPPER, JSON.stringify(job)], {
      cwd: files.dir,
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env: {
        ...process.env,
        ...input.env,
        ...(electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      },
    });
    child.on("error", () => {});
    child.unref();
    if (child.pid !== undefined) {
      const start = await processStart(child.pid);
      if (start !== null) await writeJsonAtomic(files.pid, { pid: child.pid, start });
    }
  } finally {
    await log.close();
  }
  return commandState(files);
}
