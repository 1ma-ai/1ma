// The decisions of scripts/release-linux.mjs, kept free of process and network
// access so they can be tested: which arguments are accepted, whether a commit
// may be deployed, which plugins it would strand, and the install loop with its
// rollback and theme restore.

import { realpathSync } from "node:fs";
import path from "node:path";

const FLAGS = new Set(["--replace-managed"]);
const ADD = "--add=";

export function parseArgs(argv) {
  const unknown = argv.filter(
    (arg) => arg.startsWith("-") && !FLAGS.has(arg) && !arg.startsWith(ADD),
  );
  if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")}`);
  const add = argv.filter((arg) => arg.startsWith(ADD)).map((arg) => arg.slice(ADD.length));
  if (add.some((id) => id.length === 0)) throw new Error("--add= needs a plugin id");
  const refs = argv.filter((arg) => !arg.startsWith("-"));
  if (refs.length > 1) throw new Error(`expected at most one ref, got ${refs.join(", ")}`);
  return {
    ref: refs[0] ?? "origin/main",
    replaceManaged: argv.includes("--replace-managed"),
    add,
  };
}

// A commit may be deployed only if it is on main and the newest CI run of
// that commit on main succeeded.
export function deployable({ sha, onMain, latestCiRun }) {
  if (!/^[0-9a-f]{40}$/.test(sha)) return `cannot resolve the ref to a commit (${sha})`;
  if (!onMain) return `${sha} is not on origin/main`;
  if (latestCiRun === null) return `no CI run on main for ${sha} yet`;
  if (latestCiRun.status !== "completed") return `CI for ${sha} is still ${latestCiRun.status}`;
  if (latestCiRun.conclusion !== "success")
    return `CI for ${sha} finished with ${latestCiRun.conclusion}`;
  return null;
}

// The source a plugin is installed from, as `bb plugin source --json` reports
// it: null when the plugin is not installed, "unknown" when bb does not say.
export function installedSource(json) {
  if (json === null) return null;
  const requested = JSON.parse(json).requested;
  return typeof requested === "string" && requested.length > 0 ? requested : "unknown";
}

const PATH = "path:";

// The forms bb installs a plugin from; it takes a web address for Git also
// without the git: prefix.
const knownSource = (source) =>
  /^(?:path:|builtin:|git:|npm:)/.test(source) || /^https?:\/\//i.test(source);

function requireSource(id, source) {
  if (typeof source !== "string" || !knownSource(source))
    throw new Error(`bb does not say where ${id} is installed from (${source})`);
}

// The path without links, also when its last parts do not exist.
function physical(file) {
  try {
    return realpathSync(file);
  } catch (error) {
    const parent = path.dirname(file);
    if (error.code !== "ENOENT" || parent === file) throw error;
    return path.join(physical(parent), path.basename(file));
  }
}

// Where in the release worktree a source points, or null when it points
// elsewhere.
function inRelease(source, worktree) {
  if (!source.startsWith(PATH)) return null;
  const root = physical(worktree) + path.sep;
  const directory = physical(source.slice(PATH.length));
  return directory.startsWith(root) ? directory.slice(root.length) : null;
}

// Plugins the server runs from the release worktree whose directory holds no
// plugin of that id in the target commit. Checking that commit out would delete
// or replace the code they run.
export function strandedPlugins({ installed, worktree, pluginAt }) {
  return installed
    .filter(({ id, source }) => {
      requireSource(id, source);
      const directory = inRelease(source, worktree);
      return directory !== null && pluginAt(directory) !== id;
    })
    .map(({ id }) => id);
}

// Installs each plugin from its directory in the release worktree. Only
// plugins the server already has are updated: one the owner removed stays
// removed, and a new one is installed only when named in `add`. The same goes
// for a plugin installed from a directory outside the worktree: another release
// owns it until `add` takes it over. A plugin installed from git or npm is
// replaced only with replaceManaged; if its new install fails, the previous
// install is put back so the plugin is not left missing. A plugin built into
// the app comes with the app and is never touched here. A plugin whose source
// bb does not say stops the release before anything changes. The active theme
// is restored whatever happens.
export function deployPlugins({ worktree, entries, replaceManaged, add = [], bb, log }) {
  const unknown = add.filter((id) => !entries.some((entry) => entry.id === id));
  if (unknown.length > 0)
    throw new Error(`--add names plugins this release does not have: ${unknown.join(", ")}`);
  const sources = new Map(entries.map(({ id }) => [id, bb.source(id)]));
  for (const [id, source] of sources) if (source !== null) requireSource(id, source);
  const blocked = [];
  const themeBefore = bb.activeTheme();
  try {
    for (const { id, directory, version } of entries) {
      const current = sources.get(id);
      if (current === null && !add.includes(id)) {
        log(`${id}: not on this server, left out; install it with --add=${id}`);
        continue;
      }
      if (current?.startsWith("builtin:")) {
        log(`${id}: built into the app, comes with its updates; left alone`);
        continue;
      }
      const local = current?.startsWith(PATH) ?? false;
      if (local && inRelease(current, worktree) === null && !add.includes(id)) {
        log(
          `${id}: installed from ${current.slice(PATH.length)}, outside this release; left alone, take it over with --add=${id}`,
        );
        continue;
      }
      const managed = current !== null && !local;
      if (managed && !replaceManaged) {
        blocked.push(`${id} (installed from ${current})`);
        continue;
      }
      if (managed) {
        bb.remove(id);
        log(`${id}: removed managed install ${current}`);
      }
      try {
        bb.install(directory);
      } catch (error) {
        if (!managed) throw error;
        try {
          bb.install(current);
          log(`${id}: install failed, put back ${current} (its settings were removed)`);
        } catch (restoreError) {
          throw new Error(
            `${id}: install from ${directory} failed (${error.message}) and putting back ${current} failed too (${restoreError.message})`,
            { cause: restoreError },
          );
        }
        throw error;
      }
      log(`${id}@${version}: installed from ${directory}`);
    }
  } finally {
    const themeAfter = bb.activeTheme();
    if (themeBefore !== null && themeAfter !== themeBefore) {
      bb.setTheme(themeBefore);
      log(`theme restored to ${themeBefore}`);
    }
  }
  return blocked;
}
