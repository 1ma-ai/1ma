import { execFile } from "node:child_process";
import { mkdir, open, opendir, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  CHAIN_LENGTH,
  PLUGIN_LIST_LIMIT,
  RECORD_LIMIT,
  type ReleaseChain,
  type ReleaseChainInput,
  type ReleaseCommandState,
  type ReleaseContainsInput,
  type ReleaseDeployStart,
  type ReleaseDeployStartInput,
  type ReleaseInstalled,
  type ReleaseInstalledInput,
  type ReleaseRangeInput,
  type ReleaseStartCommandInput,
  releaseInstalledOutput,
} from "../host-contract.js";
import { releaseCommandStatus, releaseStartCommand } from "./host-command.js";
import { attemptDir, errorCode, releaseRoot } from "./host-files.js";
import { type GitResult, NETWORK_TIMEOUT_MS, brief, git as runGit } from "./host-git.js";
import { livePlugins, parseRecord, recordPath } from "./install-record.mjs";

export type RunGit = (
  cwd: string,
  args: string[],
  signal: AbortSignal,
  timeout?: number,
) => Promise<GitResult>;

const ID = /^[a-z0-9-]{1,64}$/;
const PLUGIN_LIST_TIMEOUT_MS = 30_000;
export const DEPLOY_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const DEPLOY_STEP = "deploy";

function lines(text: string): string[] {
  return text.split("\n").filter((line) => line !== "");
}

function walkArgs(from: string, to: string): string[] {
  return [
    "rev-list",
    "--first-parent",
    "--ancestry-path",
    "--topo-order",
    `--max-count=${CHAIN_LENGTH}`,
    `${from}..${to}`,
  ];
}

async function present(repo: string, sha: string, signal: AbortSignal, git: RunGit) {
  return (await git(repo, ["cat-file", "-e", `${sha}^{commit}`], signal)).code === 0;
}

type Walk = { found: ReleaseChain } | { failed: string };

async function walk(
  repo: string,
  main: string,
  installed: readonly string[],
  signal: AbortSignal,
  git: RunGit,
): Promise<Walk> {
  let base = installed[0]!;
  if (installed.length > 1) {
    const independent = await git(repo, ["merge-base", "--independent", ...installed], signal);
    if (independent.code !== 0) return { failed: independent.stderr };
    const tips = lines(independent.stdout);
    if (tips.length !== 1) return { found: { status: "off_main", base: null } };
    base = tips[0]!;
  }
  const range = await git(repo, walkArgs(base, main), signal);
  if (range.code !== 0) return { failed: range.stderr };
  const chain = lines(range.stdout);
  if (chain.length === 0 && base !== main) return { found: { status: "off_main", base } };
  return { found: { status: "ok", base, chain } };
}

// Design step 2 §2.3: the installed commit that contains all others (B), and the newest
// first-parent commits of main above it that contain it. Main is fetched only when M is not
// in the checkout yet. A commit the checkout lacks while it has M is not on main.
export async function releaseChain(
  input: ReleaseChainInput,
  signal: AbortSignal,
  git: RunGit = runGit,
): Promise<ReleaseChain> {
  const repo = input.repoPath;
  const installed = [...new Set(input.installed)];
  const offMain = (): ReleaseChain => ({
    status: "off_main",
    base: installed.length === 1 ? installed[0]! : null,
  });
  const first = await walk(repo, input.main, installed, signal, git);
  if ("found" in first) return first.found;
  const lacking = async () => {
    for (const sha of installed) if (!(await present(repo, sha, signal, git))) return true;
    return false;
  };
  if (await present(repo, input.main, signal, git)) {
    return (await lacking())
      ? offMain()
      : { status: "unknown", message: `git failed: ${brief(first.failed)}` };
  }
  const tracking = `refs/remotes/${input.remote}/main`;
  const fetched = await git(
    repo,
    ["fetch", "--quiet", "--no-tags", input.remote, `+refs/heads/main:${tracking}`],
    signal,
    NETWORK_TIMEOUT_MS,
  );
  if (fetched.code !== 0) {
    return { status: "unknown", message: `fetch of main failed: ${brief(fetched.stderr)}` };
  }
  const onMain = await git(repo, ["merge-base", "--is-ancestor", input.main, tracking], signal);
  if (onMain.code !== 0) {
    return { status: "unknown", message: `the fetched main does not contain ${input.main}` };
  }
  const second = await walk(repo, input.main, installed, signal, git);
  if ("found" in second) return second.found;
  return (await lacking())
    ? offMain()
    : { status: "unknown", message: `git failed: ${brief(second.failed)}` };
}

// For retention: a commit whose object is missing is never contained and contains nothing, so
// the entry that names it is kept.
export async function releaseContains(
  input: ReleaseContainsInput,
  signal: AbortSignal,
  git: RunGit = runGit,
): Promise<{ contains: boolean[] }> {
  const repo = input.repoPath;
  const contains: boolean[] = [];
  for (const { descendant, ancestor } of input.pairs) {
    const result = await git(repo, ["merge-base", "--is-ancestor", ancestor, descendant], signal);
    if (result.code === 0 || result.code === 1) {
      contains.push(result.code === 0);
      continue;
    }
    if (
      !(await present(repo, descendant, signal, git)) ||
      !(await present(repo, ancestor, signal, git))
    ) {
      contains.push(false);
      continue;
    }
    throw new Error(`ancestry check failed: ${brief(result.stderr)}`);
  }
  return { contains };
}

// Design step 2 §2.7: the commits an attempt brought, newest first. An empty range (a re-check
// at B = G), an attempt without a recorded start, or a start the checkout lacks is attributed to
// the attempt's own commit.
export async function releaseRange(
  input: ReleaseRangeInput,
  signal: AbortSignal,
  git: RunGit = runGit,
): Promise<{ commits: string[] }> {
  const own = { commits: [input.commit] };
  if (input.from === null) return own;
  const range = await git(input.repoPath, walkArgs(input.from, input.commit), signal);
  if (range.code === 0) {
    const commits = lines(range.stdout);
    return commits.length === 0 ? own : { commits };
  }
  if (!(await present(input.repoPath, input.commit, signal, git))) {
    throw new Error(`commit ${input.commit} is not in the checkout`);
  }
  if (!(await present(input.repoPath, input.from, signal, git))) return own;
  throw new Error(`range of ${input.commit} failed: ${brief(range.stderr)}`);
}

async function readRecordText(path: string): Promise<string | null> {
  let file;
  try {
    file = await open(path, "r");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("the install record is not a regular file");
    if (info.size > RECORD_LIMIT) throw new Error("the install record is too large");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export type ListPlugins = (signal: AbortSignal) => Promise<string | null>;

export const pluginList: ListPlugins = (signal) =>
  new Promise((resolve) => {
    execFile(
      "1ma",
      ["plugin", "list", "--json"],
      { signal, timeout: PLUGIN_LIST_TIMEOUT_MS, maxBuffer: PLUGIN_LIST_LIMIT },
      (error, stdout) => resolve(error ? null : `${stdout}`),
    );
  });

// Design step 2 §2.4. The record is read here, with no process; the server's plugin list only
// when asked. A list that cannot be read is an unknown fact (null), never an empty server.
export async function releaseInstalled(
  input: ReleaseInstalledInput,
  signal: AbortSignal,
  deps: { env?: Readonly<Record<string, string | undefined>>; listPlugins?: ListPlugins } = {},
): Promise<ReleaseInstalled> {
  if (input.installRecord !== recordPath(deps.env ?? process.env)) {
    throw new Error("the install record is not the release script's record on this machine");
  }
  const text = await readRecordText(input.installRecord);
  const record = text === null ? null : parseRecord(text);
  if (!input.plugins) return releaseInstalledOutput.parse({ record });
  const listed = await (deps.listPlugins ?? pluginList)(signal);
  return releaseInstalledOutput.parse({
    record,
    plugins: listed === null ? null : livePlugins(listed),
  });
}

function inside(root: string, path: string): boolean {
  const offset = relative(root, path);
  return offset !== "" && offset !== ".." && !offset.startsWith(".." + sep) && !isAbsolute(offset);
}

export interface DeployDeps {
  readonly git?: RunGit;
  readonly now?: () => number;
  readonly startCommand?: (
    dataDir: string,
    input: ReleaseStartCommandInput,
  ) => Promise<ReleaseCommandState>;
}

export function deployArgv(input: ReleaseDeployStartInput): string[] {
  return [
    process.execPath,
    input.deployScript,
    `--commit=${input.commit}`,
    `--attempt=${input.attemptId}`,
    `--record=${input.installRecord}`,
    `--workflow=${input.workflow}`,
    ...input.buildJobs.map((job) => `--build-job=${job}`),
    ...(input.retryOf === undefined ? [] : [`--retry-of=${input.retryOf}`]),
  ];
}

// Trees of this target's earlier attempts. A command that still runs keeps its tree.
async function removeLeftovers(
  dataDir: string,
  input: ReleaseDeployStartInput,
  signal: AbortSignal,
  git: RunGit,
): Promise<void> {
  const targetDir = join(releaseRoot(dataDir), input.targetId);
  let dir;
  try {
    dir = await opendir(targetDir);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  const attempts: string[] = [];
  for await (const entry of dir) {
    if (entry.isDirectory() && ID.test(entry.name)) attempts.push(entry.name);
  }
  for (const attemptId of attempts) {
    if (attemptId !== input.attemptId) {
      const ref = { targetId: input.targetId, attemptId, step: DEPLOY_STEP } as const;
      if ((await releaseCommandStatus(dataDir, ref)).status === "running") continue;
    }
    const path = attemptDir(dataDir, input.targetId, attemptId);
    const tree = join(path, "tree");
    if (await stat(tree).catch(() => null)) {
      await git(input.repoPath, ["worktree", "remove", "--force", tree], signal);
    }
    await rm(path, { recursive: true, force: true });
  }
  await git(input.repoPath, ["worktree", "prune"], signal);
}

function refused(reason: "deadline" | "tree", message: string): ReleaseDeployStart {
  return { status: "refused", reason, message: message.slice(0, 400) };
}

// Design step 2 §4.4 Deploy, steps 1–5. One start per attempt: a second call returns the state
// of the command the first one started.
export async function releaseDeployStart(
  dataDir: string,
  input: ReleaseDeployStartInput,
  signal: AbortSignal,
  deps: DeployDeps = {},
): Promise<ReleaseDeployStart> {
  const git = deps.git ?? runGit;
  const now = deps.now ?? Date.now;
  const start = deps.startCommand ?? releaseStartCommand;
  if (process.versions.electron !== undefined) {
    throw new Error("the release script runs only on a host that runs on Node");
  }
  const ref = { targetId: input.targetId, attemptId: input.attemptId, step: DEPLOY_STEP } as const;
  const existing = await releaseCommandStatus(dataDir, ref);
  if (existing.status !== "absent") return { status: "started", command: existing };
  const late = () => refused("deadline", "the landing's deadline has passed");
  if (now() >= input.deadline) return late();
  await removeLeftovers(dataDir, input, signal, git);
  const tree = join(attemptDir(dataDir, input.targetId, input.attemptId), "tree");
  await mkdir(join(tree, ".."), { recursive: true });
  const added = await git(
    input.repoPath,
    ["worktree", "add", "--quiet", "--detach", tree, input.commit],
    signal,
  );
  if (added.code !== 0) return refused("tree", `worktree add failed: ${brief(added.stderr)}`);
  const head = await git(tree, ["rev-parse", "HEAD"], signal);
  if (head.code !== 0 || head.stdout.trim() !== input.commit) {
    return refused("tree", `the tree is not at ${input.commit}`);
  }
  const status = await git(tree, ["status", "--porcelain", "--untracked-files=all"], signal);
  if (status.code !== 0 || status.stdout.trim() !== "") {
    return refused("tree", "the tree is not clean");
  }
  const root = await realpath(tree);
  const script = await realpath(join(tree, input.deployScript)).catch(() => null);
  if (script === null || !inside(root, script) || !(await stat(script)).isFile()) {
    return refused("tree", `${input.deployScript} is not a file of the tree`);
  }
  if (now() >= input.deadline) return late();
  const command = await start(dataDir, {
    ...ref,
    run: 0,
    cwd: tree,
    argv: deployArgv(input),
    env: {},
    timeoutMs: DEPLOY_TIMEOUT_MS,
  });
  return { status: "started", command };
}
