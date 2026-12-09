import { execFile } from "node:child_process";
import {
  GH_MERGE_TIMEOUT_MS,
  GH_MESSAGE_LIMIT,
  GH_OUTPUT_LIMIT,
  type GhMergeInput,
  type GhMergeResult,
  type GhRequest,
  type GhResult,
  ghArgs,
  ghMergeArgs,
} from "./host-contract.js";
import { responseMessage, splitIncluded } from "./release/gh-response.mjs";

const GH_READ_TIMEOUT_MS = 20_000;

export interface GhOptions {
  readonly command?: readonly string[];
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

interface GhRun {
  stdout: string;
  stderr: string;
  failure: string | null;
}

function runGh(
  args: readonly string[],
  signal: AbortSignal,
  { command = ["gh"], timeoutMs = GH_READ_TIMEOUT_MS }: GhOptions,
): Promise<GhRun> {
  const [file, ...prefix] = command;
  return new Promise((resolve) => {
    execFile(
      file ?? "gh",
      [...prefix, ...args],
      {
        signal,
        timeout: timeoutMs,
        maxBuffer: GH_OUTPUT_LIMIT,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" },
      },
      (error, stdout, stderr) =>
        resolve({
          stdout: `${stdout}`,
          stderr: `${stderr}`,
          failure: error ? (error.killed ? "timed out" : error.message.split("\n")[0]!) : null,
        }),
    );
  });
}

function detail(run: GhRun, fallback: string): string {
  const tail = run.stderr.trim().split("\n").slice(-3).join(" ");
  return `${run.failure ?? fallback} ${tail}`.trim().slice(0, GH_MESSAGE_LIMIT);
}

export async function ghRead(
  request: GhRequest,
  signal: AbortSignal,
  options: GhOptions = {},
): Promise<GhResult> {
  const run = await runGh(ghArgs(request), signal, options);
  const included = splitIncluded(run.stdout);
  if (run.failure !== null || included === null || included.httpStatus >= 300) {
    return {
      status: "error",
      message: detail(run, "unexpected gh output"),
      httpStatus: included?.httpStatus,
    };
  }
  return { status: "ok", body: included.body, httpStatus: included.httpStatus };
}

// Sent once: whatever happens, the answer is data for recognition (design step 2 §4.1).
export async function ghMerge(
  input: GhMergeInput,
  signal: AbortSignal,
  options: GhOptions = {},
): Promise<GhMergeResult> {
  const now = options.now ?? Date.now;
  if (now() >= input.deadline) return { status: "refused", reason: "deadline" };
  const run = await runGh(ghMergeArgs(input), signal, {
    timeoutMs: GH_MERGE_TIMEOUT_MS,
    ...options,
  });
  const included = splitIncluded(run.stdout);
  if (included === null) return { status: "no_answer", message: detail(run, "no answer") };
  return {
    status: "answered",
    httpStatus: included.httpStatus,
    message: responseMessage(included.body),
  };
}
