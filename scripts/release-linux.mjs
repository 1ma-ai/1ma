import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pluginId } from "./lib/plugin-id.mjs";
import {
  deployPlugins,
  deployable,
  installedSource,
  parseArgs,
  strandedPlugins,
} from "./lib/release-linux.mjs";

// Another repository that carries this script releases its own plugins with it:
// ONEMA_RELEASE_SOURCE is its checkout, ONEMA_REPO its name on GitHub and
// ONEMA_RELEASE_WORKTREE a worktree of its own.
const repo = path.resolve(
  process.env.ONEMA_RELEASE_SOURCE ?? path.join(path.dirname(fileURLToPath(import.meta.url)), ".."),
);
const worktree = path.resolve(
  process.env.ONEMA_RELEASE_WORKTREE ?? path.join(homedir(), ".local/share/1ma/release"),
);
const heavy = process.env.ONEMA_HEAVY ?? path.join(homedir(), ".claude/bin/heavy");
const bb = process.env.BB_CLI ?? "bb";
const github = process.env.ONEMA_REPO ?? "1ma-ai/1ma";
const { ref, replaceManaged, add } = parseArgs(process.argv.slice(2));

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
  if (held.status === 75)
    console.error("another release is running on this server; try again later");
  process.exit(held.status ?? 1);
}
// Only this process holds the lock: a release started by one of its commands
// has to ask for it.
delete process.env.ONEMA_RELEASE_LOCKED;

const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:${process.env.PATH ?? ""}` };

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, { encoding: "utf8", env, ...options });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`${command} ${commandArgs.join(" ")} exited ${result.status}\n${output}`);
  }
  return output;
}

function succeeds(command, commandArgs) {
  return spawnSync(command, commandArgs, { encoding: "utf8", env }).status === 0;
}

run("git", ["-C", repo, "fetch", "--quiet", "origin", "main", "--tags"]);
const resolved = spawnSync("git", ["-C", repo, "rev-parse", "--verify", `${ref}^{commit}`], {
  encoding: "utf8",
  env,
});
const sha = resolved.status === 0 ? resolved.stdout.trim() : "";
const runs = sha
  ? JSON.parse(
      run("gh", [
        "run",
        "list",
        "--repo",
        github,
        "--workflow",
        "ci.yml",
        "--branch",
        "main",
        "--event",
        "push",
        "--commit",
        sha,
        "--limit",
        "1",
        "--json",
        "status,conclusion",
      ]),
    )
  : [];
const refusal = deployable({
  sha,
  onMain:
    sha !== "" && succeeds("git", ["-C", repo, "merge-base", "--is-ancestor", sha, "origin/main"]),
  latestCiRun: runs[0] ?? null,
});
if (refusal !== null) throw new Error(`not deploying ${ref}: ${refusal}`);

const stranded = strandedPlugins({
  installed: JSON.parse(run(bb, ["plugin", "list", "--json"])).plugins,
  worktree,
  pluginAt: (directory) => {
    const manifest = spawnSync("git", ["-C", repo, "show", `${sha}:${directory}/package.json`], {
      encoding: "utf8",
      env,
    });
    return manifest.status === 0 ? pluginId(JSON.parse(manifest.stdout).name) : null;
  },
});
if (stranded.length > 0)
  throw new Error(
    `not deploying ${ref}: this server runs ${stranded.join(", ")} from ${worktree}, and ${sha.slice(0, 7)} does not have it; move it to its new release or remove it first`,
  );

function requireClean(...options) {
  const status = ["status", "--porcelain", "--untracked-files=no", ...options];
  const dirty = run("git", ["-C", worktree, ...status]).trim();
  if (dirty.length > 0)
    throw new Error(`release worktree ${worktree} has local changes:\n${dirty}`);
}

if (existsSync(path.join(worktree, ".git"))) {
  // A submodule left at another commit by an interrupted release is put right
  // below, where its own local changes are looked for too.
  requireClean("--ignore-submodules=all");
  run("git", ["-C", worktree, "checkout", "--quiet", "--detach", sha]);
} else {
  run("git", ["-C", repo, "worktree", "add", "--detach", worktree, sha]);
}
if (existsSync(path.join(worktree, ".gitmodules"))) {
  run("git", ["-C", worktree, "submodule", "update", "--init"]);
  requireClean();
}
console.log(`release worktree ${worktree} at ${ref} (${sha.slice(0, 7)}), CI green on main`);

run(heavy, ["--wait", "300", "corepack", "pnpm", "install", "--frozen-lockfile", "--prod"], {
  cwd: worktree,
});
console.log("production dependencies installed inside the heavy queue");

const collection = JSON.parse(readFileSync(path.join(worktree, ".bb/plugins.json"), "utf8"));
const entries = collection.plugins.map((entry) => {
  const directory = path.join(worktree, entry.source);
  const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
  return { id: pluginId(manifest.name), directory, version: manifest.version };
});
const blocked = deployPlugins({
  worktree,
  entries,
  replaceManaged,
  add,
  log: (line) => console.log(line),
  bb: {
    activeTheme: () => JSON.parse(run(bb, ["theme", "list", "--json"])).active?.themeId ?? null,
    setTheme: (id) => run(bb, ["theme", "set", id]),
    source: (id) => {
      const result = spawnSync(bb, ["plugin", "source", id, "--json"], { encoding: "utf8", env });
      return installedSource(result.status === 0 ? result.stdout : null);
    },
    remove: (id) => run(bb, ["plugin", "remove", id, "--yes"]),
    install: (from) => run(bb, ["plugin", "install", from, "--yes"]),
  },
});
if (blocked.length > 0) {
  console.error(
    `skipped plugins installed from git or npm; rerun with --replace-managed to remove and reinstall them (their settings are deleted):\n  ${blocked.join("\n  ")}`,
  );
  process.exit(2);
}
