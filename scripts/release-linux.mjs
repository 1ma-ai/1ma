import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, Stop, parseArgs } from "./lib/release-linux.mjs";
import { recordPath } from "./lib/release/install-record.mjs";
import { release } from "./lib/release/run.mjs";

// Installs one commit of main on this server and records how it went. Another
// repository that carries this script releases its own plugins with it:
// ONEMA_RELEASE_SOURCE is its checkout, ONEMA_REPO its name on GitHub and
// ONEMA_RELEASE_WORKTREE the one tree its releases before this script used.
const repo = path.resolve(
  process.env.ONEMA_RELEASE_SOURCE ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
);
const github = process.env.ONEMA_REPO ?? "1ma-ai/1ma";
const TREE = ".tree-";

function lockOrExit() {
  // One release at a time on this server, whichever repository it comes from:
  // between reading where the plugins are installed from and installing them,
  // another one could move them. The lock goes away with the process.
  const lock =
    process.env.ONEMA_RELEASE_LOCK ?? path.join(homedir(), ".local/share/1ma/release.lock");
  if (process.env.ONEMA_RELEASE_LOCKED !== lock) {
    mkdirSync(path.dirname(lock), { recursive: true });
    const held = spawnSync(
      "flock",
      [
        "--close",
        "--nonblock",
        "--conflict-exit-code",
        "75",
        lock,
        process.execPath,
        ...process.argv.slice(1),
      ],
      { stdio: "inherit", env: { ...process.env, ONEMA_RELEASE_LOCKED: lock } },
    );
    if (held.error) throw held.error;
    if (held.status === EXIT.busy)
      console.error("nothing released: the server or its queue is busy; try again later");
    process.exit(held.status ?? 1);
  }
  // Only this process holds the lock: a release started by one of its commands
  // has to ask for it.
  delete process.env.ONEMA_RELEASE_LOCKED;
  return lock;
}

// Commands of the release find the Node that runs it, and nothing of its own state.
function commandEnv() {
  const {
    ONEMA_RELEASE_LOCKED: _locked,
    ONEMA_RELEASE_SOURCE: _source,
    ONEMA_RELEASE_TREE: _tree,
    ...env
  } = process.env;
  return { ...env, PATH: `${path.dirname(process.execPath)}:${env.PATH ?? ""}` };
}

function git(directory, ...args) {
  const result = spawnSync("git", ["-C", directory, ...args], {
    encoding: "utf8",
    env: commandEnv(),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function need(result, what) {
  if (result.status !== 0) throw new Error(`${what} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

// The tree is the commit, with every submodule at the commit it records.
function isTreeOf(directory, commit) {
  const lines = (...args) => need(git(directory, ...args), `git ${args[0]}`);
  return (
    lines("rev-parse", "HEAD") === commit &&
    lines("status", "--porcelain", "--untracked-files=all") === "" &&
    !/^[-+U]/m.test(lines("submodule", "status"))
  );
}

// The code that installs a commit is that commit's own, whatever checkout the
// command was started from.
function releaseFromOwnTree(commit, root, lock) {
  for (const name of readdirSync(root).filter((entry) => entry.startsWith(TREE))) {
    git(repo, "worktree", "remove", "--force", path.join(root, name));
    rmSync(path.join(root, name), { recursive: true, force: true });
  }
  git(repo, "worktree", "prune");
  const tree = path.join(root, `${TREE}${commit}`);
  try {
    need(git(repo, "worktree", "add", "--quiet", "--detach", tree, commit), "git worktree add");
    if (existsSync(path.join(tree, ".gitmodules")))
      need(git(tree, "submodule", "update", "--quiet", "--init"), "git submodule update");
    const args = process.argv
      .slice(2)
      .filter((arg) => arg.startsWith("-") && !arg.startsWith("--commit="));
    const { ONEMA_RELEASE_SOURCE: _, ...rest } = process.env;
    const run = spawnSync(
      process.execPath,
      [path.join(tree, "scripts/release-linux.mjs"), `--commit=${commit}`, ...args],
      {
        stdio: "inherit",
        env: { ...rest, ONEMA_RELEASE_LOCKED: lock, ONEMA_RELEASE_TREE: tree },
      },
    );
    if (run.error) throw run.error;
    return run.status ?? 1;
  } finally {
    git(repo, "worktree", "remove", "--force", tree);
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const record = recordPath(process.env, github);
  if (record === null) throw new Stop(EXIT.usage, "HOME is not set");
  if (options.record !== null && options.record !== record)
    throw new Stop(EXIT.usage, `--record must be ${record}`);
  const lock = lockOrExit();
  const root = path.dirname(record);
  mkdirSync(root, { recursive: true, mode: 0o700 });

  need(git(repo, "fetch", "--quiet", "origin", "main", "--tags"), "git fetch");
  const resolved = git(repo, "rev-parse", "--verify", "--quiet", `${options.ref}^{commit}`);
  if (resolved.status !== 0) throw new Stop(EXIT.usage, `${options.ref} is not a commit`);
  const commit = resolved.stdout.trim();
  if (git(repo, "merge-base", "--is-ancestor", commit, "origin/main").status !== 0)
    throw new Stop(EXIT.refused, `not releasing ${commit}: it is not on origin/main`);

  const own = process.env.ONEMA_RELEASE_TREE !== undefined;
  delete process.env.ONEMA_RELEASE_TREE;
  if (!isTreeOf(repo, commit)) {
    if (own) throw new Error(`the release tree ${repo} is not a clean tree at ${commit}`);
    return releaseFromOwnTree(commit, root, lock);
  }
  return release({
    commit,
    options,
    record,
    repo,
    github,
    git,
    env: commandEnv(),
    legacy: path.resolve(
      process.env.ONEMA_RELEASE_WORKTREE ?? path.join(homedir(), ".local/share/1ma/release"),
    ),
    bb: process.env.BB_CLI ?? "1ma",
    heavy: process.env.ONEMA_HEAVY ?? path.join(homedir(), ".claude/bin/heavy"),
    settleMs: Number(process.env.ONEMA_RELEASE_SETTLE_MS ?? 600_000),
    log: (line) => console.log(line),
  });
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = error instanceof Stop ? error.code : 1;
}
