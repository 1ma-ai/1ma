import { execFile } from "node:child_process";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join, relative, sep, isAbsolute } from "node:path";
import { z } from "zod";
import type {
  ReleaseCleanupInput,
  ReleasePrepareInput,
  ReleasePrepareOutput,
  ReleasePushInput,
  ReleasePushOutput,
  ReleaseReadRemoteInput,
  ReleaseRevertInput,
} from "../host-contract.js";
import { releasePrepareOutput } from "../host-contract.js";
import { attemptDir, errorCode, readJsonFile, releaseRoot, writeJsonAtomic } from "./host-files.js";

const LOCAL_TIMEOUT_MS = 60_000;
export const NETWORK_TIMEOUT_MS = 180_000;
const OUTPUT_LIMIT = 4 * 1024 * 1024;

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) {
    delete env[name];
  }
  return env;
}

export function brief(text: string): string {
  return text.trim().split("\n").slice(-3).join(" ").slice(0, 400);
}

export function git(
  cwd: string,
  args: string[],
  signal: AbortSignal,
  timeout = LOCAL_TIMEOUT_MS,
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, signal, timeout, maxBuffer: OUTPUT_LIMIT, env: gitEnv() },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") {
          reject(new Error(`git ${args[0]} failed: ${error.message.split("\n")[0]}`));
          return;
        }
        resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
      },
    );
  });
}

async function gitOk(
  cwd: string,
  args: string[],
  signal: AbortSignal,
  timeout = LOCAL_TIMEOUT_MS,
): Promise<string> {
  const result = await git(cwd, args, signal, timeout);
  if (result.code !== 0) throw new Error(`git ${args[0]} failed: ${brief(result.stderr)}`);
  return result.stdout.trim();
}

export async function hasCommit(repo: string, sha: string, signal: AbortSignal): Promise<boolean> {
  return (await git(repo, ["cat-file", "-e", `${sha}^{commit}`], signal)).code === 0;
}

async function fetchCommits(
  repo: string,
  remote: string,
  shas: string[],
  signal: AbortSignal,
): Promise<void> {
  await gitOk(repo, ["fetch", "--quiet", "--no-tags", remote], signal, NETWORK_TIMEOUT_MS);
  const missing: string[] = [];
  for (const sha of shas) if (!(await hasCommit(repo, sha, signal))) missing.push(sha);
  if (missing.length === 0) return;
  await gitOk(
    repo,
    ["fetch", "--quiet", "--no-tags", remote, ...missing],
    signal,
    NETWORK_TIMEOUT_MS,
  );
  for (const sha of missing) {
    if (!(await hasCommit(repo, sha, signal))) throw new Error(`commit ${sha} is not available`);
  }
}

async function dropWorktree(repo: string, tree: string, signal: AbortSignal): Promise<void> {
  await git(repo, ["worktree", "remove", "--force", tree], signal);
  await rm(tree, { recursive: true, force: true });
  await git(repo, ["worktree", "prune"], signal);
}

const prepareRecord = z.object({ input: z.string(), result: releasePrepareOutput }).strict();

export async function releasePrepare(
  dataDir: string,
  input: ReleasePrepareInput,
  signal: AbortSignal,
): Promise<ReleasePrepareOutput> {
  const dir = attemptDir(dataDir, input.targetId, input.attemptId);
  await mkdir(dir, { recursive: true });
  const recordPath = join(dir, "prepare.json");
  const key = JSON.stringify([input.repoPath, input.remote, input.baseSha, input.heads]);
  const recorded = await readJsonFile(recordPath);
  if (recorded !== undefined) {
    const parsed = prepareRecord.parse(recorded);
    if (parsed.input !== key) throw new Error("attempt was prepared with different inputs");
    return parsed.result;
  }
  const repo = input.repoPath;
  await fetchCommits(
    repo,
    input.remote,
    [input.baseSha, ...input.heads.map((head) => head.sha)],
    signal,
  );
  const tree = join(dir, "tree");
  await dropWorktree(repo, tree, signal);
  await gitOk(repo, ["worktree", "add", "--quiet", "--detach", tree, input.baseSha], signal);
  const merged: number[] = [];
  const conflicts: number[] = [];
  for (const head of input.heads) {
    const result = await git(tree, ["merge", "--no-ff", "--no-edit", head.sha], signal);
    if (result.code === 0) {
      merged.push(head.pr);
      continue;
    }
    const unmerged = await gitOk(tree, ["diff", "--name-only", "--diff-filter=U"], signal);
    const merging = await git(tree, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], signal);
    if (unmerged === "" && merging.code !== 0) {
      throw new Error(`merge of #${head.pr} failed: ${brief(result.stderr || result.stdout)}`);
    }
    await gitOk(tree, ["merge", "--abort"], signal);
    conflicts.push(head.pr);
  }
  const candidateSha = await gitOk(tree, ["rev-parse", "HEAD"], signal);
  const output = releasePrepareOutput.parse({ merged, conflicts, candidateSha, worktree: tree });
  await writeJsonAtomic(recordPath, { input: key, result: output });
  return output;
}

export async function releaseReadRemote(
  input: ReleaseReadRemoteInput,
  signal: AbortSignal,
): Promise<{ sha: string | null }> {
  const ref = `refs/heads/${input.branch}`;
  const out = await gitOk(
    input.repoPath,
    ["ls-remote", input.remote, ref],
    signal,
    NETWORK_TIMEOUT_MS,
  );
  for (const line of out.split("\n")) {
    const [sha, name] = line.split("\t");
    if (name === ref && sha) return { sha };
  }
  return { sha: null };
}

export async function releasePush(
  input: ReleasePushInput,
  signal: AbortSignal,
): Promise<ReleasePushOutput> {
  const repo = input.repoPath;
  const ancestry = await git(
    repo,
    ["merge-base", "--is-ancestor", input.expectedOldSha, input.newSha],
    signal,
  );
  if (ancestry.code === 1) {
    return { status: "error", message: "the new commit does not descend from the expected one" };
  }
  if (ancestry.code !== 0) {
    return { status: "error", message: `ancestry check failed: ${brief(ancestry.stderr)}` };
  }
  const ref = `refs/heads/${input.branch}`;
  const result = await git(
    repo,
    [
      "push",
      "--porcelain",
      `--force-with-lease=${ref}:${input.expectedOldSha}`,
      input.remote,
      `${input.newSha}:${ref}`,
    ],
    signal,
    NETWORK_TIMEOUT_MS,
  );
  if (result.code === 0) return { status: "pushed", message: brief(result.stdout) };
  const refused = result.stdout.split("\n").find((line) => line.startsWith("!"));
  if (refused) return { status: "rejected", message: refused.slice(0, 400) };
  return { status: "error", message: brief(result.stderr || result.stdout) };
}

const revertRecord = z
  .object({ input: z.string(), revertSha: z.string().regex(/^[0-9a-f]{40,64}$/) })
  .strict();

export async function releaseRevertCommit(
  dataDir: string,
  input: ReleaseRevertInput,
  signal: AbortSignal,
): Promise<{ revertSha: string }> {
  const dir = attemptDir(dataDir, input.targetId, input.attemptId);
  await mkdir(dir, { recursive: true });
  const recordPath = join(dir, "revert.json");
  const key = JSON.stringify([input.repoPath, input.currentSha, input.publishedSha]);
  const recorded = await readJsonFile(recordPath);
  if (recorded !== undefined) {
    const parsed = revertRecord.parse(recorded);
    if (parsed.input !== key) throw new Error("attempt was reverted with different inputs");
    return { revertSha: parsed.revertSha };
  }
  const repo = input.repoPath;
  await fetchCommits(repo, input.remote, [input.currentSha, input.publishedSha], signal);
  const tree = await gitOk(repo, ["rev-parse", `${input.publishedSha}^{tree}`], signal);
  const revertSha = await gitOk(
    repo,
    ["commit-tree", tree, "-p", input.currentSha, "-m", `Revert release ${input.attemptId}`],
    signal,
  );
  await writeJsonAtomic(recordPath, { input: key, revertSha });
  return { revertSha };
}

function inside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== "" && offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset);
}

export async function releaseCleanup(
  dataDir: string,
  input: ReleaseCleanupInput,
  signal: AbortSignal,
): Promise<Record<string, never>> {
  const dir = attemptDir(dataDir, input.targetId, input.attemptId);
  let real: string;
  let root: string;
  try {
    real = await realpath(dir);
    root = await realpath(releaseRoot(dataDir));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return {};
    throw error;
  }
  if (!inside(root, real)) throw new Error("attempt directory is outside the release data");
  await dropWorktree(input.repoPath, join(real, "tree"), signal);
  await rm(real, { recursive: true, force: true });
  return {};
}
