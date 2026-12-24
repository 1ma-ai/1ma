// The install record the release script writes and a release plugin reads. Both sides use this
// file (a plugin carries an identical copy), so "the server is as recorded" is one rule: the
// script installs `pluginsToInstall`, records `done` only when `serverAt` holds, and the plugin
// trusts the server with `matchesServer` over the same repository. Node built-ins only: the
// script loads it from the tree it deploys.
//
// The format changes only by adding fields. A reader ignores fields it does not know; a record
// it cannot read is unknown. Outcomes, phases and failure causes are closed lists; a `not_run`
// cause is open, because a newer script may add one and every `not_run` means the same thing.

import path from "node:path";

const SHA = /^[0-9a-f]{40}$/;

export const PHASES = ["preparing", "installing", "ended"];
export const OUTCOMES = ["done", "failed", "not_restored", "not_run", "interrupted"];
export const FAILED_CAUSES = ["check", "install", "prepare"];
export const NOT_RUN_CAUSES = [
  "superseded",
  "already_failed",
  "blocked",
  "resources",
  "interrupted",
  "refused",
];

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha(value) {
  return typeof value === "string" && SHA.test(value) ? value : undefined;
}

function shaOrNull(value) {
  return value === null ? null : sha(value);
}

function text(value) {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function textOrNull(value) {
  return value === null || value === undefined
    ? null
    : typeof value === "string"
      ? value
      : undefined;
}

function parsePlugins(value) {
  if (!isObject(value)) return undefined;
  const plugins = {};
  for (const [id, entry] of Object.entries(value)) {
    if (!isObject(entry)) return undefined;
    const commit = shaOrNull(entry.commit);
    const rootDir = entry.rootDir === null ? null : text(entry.rootDir);
    if (commit === undefined || rootDir === undefined) return undefined;
    if ((commit === null) !== (rootDir === null)) return undefined;
    plugins[id] = { commit, rootDir, ...(commit === null && entry.cut === true && { cut: true }) };
  }
  return Object.keys(plugins).length > 0 ? plugins : undefined;
}

function parseVerified(value) {
  if (value === null || value === undefined) return null;
  if (!isObject(value) || !isObject(value.plugins) || !Array.isArray(value.repository))
    return undefined;
  const commit = sha(value.commit);
  const at = text(value.at);
  const attempt = text(value.attempt);
  if (commit === undefined || at === undefined || attempt === undefined) return undefined;
  if (!value.repository.every((id) => text(id) !== undefined)) return undefined;
  const plugins = {};
  for (const [id, rootDir] of Object.entries(value.plugins)) {
    if (text(rootDir) === undefined) return undefined;
    plugins[id] = rootDir;
  }
  return { commit, plugins, repository: [...value.repository], at, attempt };
}

function parseAttempt(value) {
  if (!isObject(value)) return undefined;
  const id = text(value.id);
  const commit = sha(value.commit);
  const from = shaOrNull(value.from ?? null);
  const startedAt = text(value.startedAt);
  const endedAt =
    value.endedAt === null || value.endedAt === undefined ? null : text(value.endedAt);
  const phase = PHASES.includes(value.phase) ? value.phase : undefined;
  const reason = textOrNull(value.reason);
  const restoredTo = shaOrNull(value.restoredTo ?? null);
  const plugins =
    value.plugins === undefined
      ? []
      : Array.isArray(value.plugins) && value.plugins.every((p) => text(p) !== undefined)
        ? [...value.plugins]
        : undefined;
  if (
    id === undefined ||
    commit === undefined ||
    from === undefined ||
    startedAt === undefined ||
    endedAt === undefined ||
    phase === undefined ||
    reason === undefined ||
    restoredTo === undefined ||
    plugins === undefined
  )
    return undefined;
  const outcome = value.outcome ?? null;
  const cause = value.cause ?? null;
  if (phase !== "ended") {
    if (outcome !== null || cause !== null || endedAt !== null || restoredTo !== null)
      return undefined;
    return {
      id,
      commit,
      from,
      startedAt,
      endedAt,
      phase,
      outcome,
      cause,
      plugins,
      reason,
      restoredTo,
    };
  }
  if (!OUTCOMES.includes(outcome) || endedAt === null) return undefined;
  if (outcome === "failed") {
    if (!FAILED_CAUSES.includes(cause)) return undefined;
    if ((cause === "prepare") !== (restoredTo === null)) return undefined;
  } else if (outcome === "not_run") {
    if (text(cause) === undefined || restoredTo !== null) return undefined;
  } else if (cause !== null || restoredTo !== null) {
    return undefined;
  }
  return {
    id,
    commit,
    from,
    startedAt,
    endedAt,
    phase,
    outcome,
    cause,
    plugins,
    reason,
    restoredTo,
  };
}

export function parseRecord(json) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(value)) return null;
  const plugins = parsePlugins(value.plugins);
  const baseline = shaOrNull(value.baseline ?? null);
  const verified = parseVerified(value.verified);
  if (plugins === undefined || baseline === undefined || verified === undefined) return null;
  const rawAttempts = value.attempts === undefined ? [] : value.attempts;
  if (!Array.isArray(rawAttempts)) return null;
  const attempts = [];
  const ids = new Set();
  for (const raw of rawAttempts) {
    const attempt = parseAttempt(raw);
    if (attempt === undefined || ids.has(attempt.id)) return null;
    ids.add(attempt.id);
    attempts.push(attempt);
  }
  if (Object.values(plugins).every((p) => p.commit === null) && baseline === null) return null;
  return { plugins, baseline, verified, attempts };
}

export function installedCommits(record) {
  const commits = new Set();
  for (const entry of Object.values(record.plugins))
    if (entry.commit !== null) commits.add(entry.commit);
  if (record.baseline !== null) commits.add(record.baseline);
  return [...commits];
}

const CHANGED = new Set(["done", "not_restored", "interrupted"]);

function reachedInstalling(attempt) {
  if (attempt.phase === "installing") return true;
  if (attempt.phase !== "ended") return false;
  if (attempt.outcome === "failed") return attempt.cause !== "prepare";
  return CHANGED.has(attempt.outcome);
}

export function lastChange(record) {
  for (let i = record.attempts.length - 1; i >= 0; i -= 1) {
    if (reachedInstalling(record.attempts[i])) return record.attempts[i];
  }
  return null;
}

export function isMixed(record) {
  const commits = Object.values(record.plugins).map((p) => p.commit);
  if (commits.some((c) => c === null)) return true;
  if (new Set(commits).size > 1) return true;
  const change = lastChange(record);
  if (change === null) return false;
  return (
    change.phase === "installing" ||
    change.outcome === "not_restored" ||
    change.outcome === "interrupted"
  );
}

export function recordVerified(record, commit) {
  if (isMixed(record)) return false;
  if (Object.values(record.plugins).some((p) => p.commit !== commit)) return false;
  if (record.verified?.commit !== commit) return false;
  if (blockingFailure(record, commit) !== null) return false;
  const change = lastChange(record);
  if (change === null) return true;
  if (change.outcome === "done") return change.commit === commit;
  return change.outcome === "failed" && change.restoredTo === commit;
}

function isDecisive(attempt) {
  if (attempt.phase === "installing") return true;
  return attempt.phase === "ended" && attempt.outcome !== "not_run";
}

function newestDecisive(attempts, commit) {
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    if (attempts[i].commit === commit && isDecisive(attempts[i])) return attempts[i];
  }
  return null;
}

export function blockingFailure(record, commit) {
  const attempt = newestDecisive(record.attempts, commit);
  return attempt === null || attempt.outcome === "done" ? null : attempt;
}

// `ran`: the plugin ran before the release touched it, so one that now waits for its settings
// was broken by the release.
export function isAccepted(plugin, ran = false) {
  return (
    (plugin.state === "running" && !plugin.reloadFailed) ||
    plugin.state === "disabled" ||
    (plugin.state === "needs-configuration" && !ran)
  );
}

function liveState(entry) {
  if (!entry.enabled) return "disabled";
  if (entry.status === "running") return "running";
  if (entry.status === "needs-configuration") return "needs-configuration";
  return "other";
}

function within(directory, root) {
  const offset = path.relative(root, directory);
  return offset !== "" && offset !== ".." && !offset.startsWith("../") && !path.isAbsolute(offset);
}

function sourceKind(source, rootDir, owned) {
  if (typeof source !== "string") return "managed";
  if (source.startsWith("builtin:")) return "builtin";
  if (!source.startsWith("path:")) return "managed";
  if (owned === null) return "path";
  return rootDir !== null && owned.some((root) => within(rootDir, root)) ? "path" : "outside";
}

// `1ma plugin list --json`, read the same way by the script and the plugin. A list that cannot
// be read whole is null: the server's state is then unknown, never "nothing installed".
// `owned` are the folders this release installs from: a plugin running from another folder is
// `outside`, because another release or a person put it there.
export function livePlugins(json, owned = null) {
  let value;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(value) || !Array.isArray(value.plugins)) return null;
  const plugins = [];
  const ids = new Set();
  for (const entry of value.plugins) {
    if (!isObject(entry)) return null;
    const id = text(entry.id);
    if (id === undefined || ids.has(id)) return null;
    if (typeof entry.status !== "string" || typeof entry.enabled !== "boolean") return null;
    ids.add(id);
    const rootDir = text(entry.rootDir) ?? null;
    plugins.push({
      id,
      rootDir,
      source: sourceKind(entry.source, rootDir, owned),
      state: liveState(entry),
      reloadFailed:
        entry.enabled &&
        entry.status === "running" &&
        typeof entry.statusDetail === "string" &&
        entry.statusDetail.startsWith("reload failed"),
    });
  }
  return plugins;
}

// A plugin built into the app comes and goes with the app, and one outside this release's folders
// belongs to someone else: no release installs, checks or returns them, whatever the repository
// holds.
function listedFrom(repository, live) {
  const ids = new Set(repository);
  return live.filter(
    (plugin) => ids.has(plugin.id) && plugin.source !== "builtin" && plugin.source !== "outside",
  );
}

export function matchesServer(expected, live) {
  const ids = Object.keys(expected.plugins);
  const listed = listedFrom([...expected.repository, ...ids], live);
  if (ids.length === 0 || listed.length !== ids.length) return false;
  return listed.every(
    (plugin) => expected.plugins[plugin.id] === plugin.rootDir && isAccepted(plugin),
  );
}

export function trusted(record, commit, live) {
  if (!recordVerified(record, commit)) return false;
  return live === null || matchesServer(record.verified, live);
}

// `installed` are the plugins this attempt installed: each must be listed afterwards, or the
// install did not register and the attempt fails its check. `ran` are those that ran before it.
// One a person removed or turned off meanwhile stays so: no release does that to a plugin.
export function serverAt({ repository, live, atTarget, installed = [], ran = [] }) {
  const listed = listedFrom(repository, live);
  if (listed.length === 0) return null;
  if (!installed.every((id) => listed.some((plugin) => plugin.id === id))) return null;
  if (!listed.every((plugin) => isAccepted(plugin, ran.includes(plugin.id)) && atTarget(plugin)))
    return null;
  return Object.fromEntries(listed.map((plugin) => [plugin.id, plugin.rootDir]));
}

// `add` takes over a plugin that runs from outside. An unlisted plugin comes back only when `add`
// names it or its install was cut: one the owner removed stays removed.
export function pluginsToInstall({ record, live, repository, changed, add, target, atTarget }) {
  const listed = new Map(listedFrom(repository, live).map((plugin) => [plugin.id, plugin]));
  const sources = new Map(live.map((plugin) => [plugin.id, plugin.source]));
  const mixed = record === null || isMixed(record);
  return repository.filter((id) => {
    if (sources.get(id) === "builtin") return false;
    if (sources.get(id) === "outside") return add.includes(id);
    const plugin = listed.get(id);
    const entry = record?.plugins[id];
    if (plugin === undefined) return add.includes(id) || entry?.cut === true;
    if (changed.includes(id)) return true;
    if (mixed && entry?.commit !== target) return true;
    return !isAccepted(plugin) || !atTarget(plugin);
  });
}

export const RETENTION = { days: 30, newest: 200, notRun: 20 };

export function retainedAttempts(record, { now, contains, limits = RETENTION }) {
  const attempts = record.attempts;
  const keep = new Set();
  const verified = record.verified?.commit ?? null;
  const notRun = attempts.filter((a) => a.phase === "ended" && a.outcome === "not_run");
  const newestNotRun = new Set(notRun.slice(-limits.notRun).map((a) => a.id));
  attempts.forEach((attempt, index) => {
    if (attempt.phase !== "ended") keep.add(attempt.id);
    if (attempt.outcome === "not_run" && !newestNotRun.has(attempt.id)) return;
    const recent =
      now - Date.parse(attempt.endedAt ?? attempt.startedAt) < limits.days * 86_400_000;
    if (recent || index >= attempts.length - limits.newest) keep.add(attempt.id);
  });
  const change = lastChange(record);
  if (change !== null) keep.add(change.id);
  for (const commit of new Set(attempts.map((a) => a.commit))) {
    if (verified !== null && commit !== verified && contains(verified, commit)) continue;
    const decisive = newestDecisive(attempts, commit);
    if (decisive !== null) keep.add(decisive.id);
  }
  return attempts.filter((attempt) => keep.has(attempt.id));
}

// The script's fixed record path, one per released repository. Only these two variables decide
// where it is.
const OPEN_REPOSITORY = "1ma-ai/1ma";

export function recordPath(env, repo = OPEN_REPOSITORY) {
  const data = env.XDG_DATA_HOME;
  const base =
    data !== undefined && path.isAbsolute(data)
      ? data
      : env.HOME !== undefined && path.isAbsolute(env.HOME)
        ? path.join(env.HOME, ".local/share")
        : null;
  if (base === null) return null;
  const folder = repo === OPEN_REPOSITORY ? "releases" : `releases-${repo.split("/").pop()}`;
  return path.join(base, "1ma", folder, "record.json");
}
