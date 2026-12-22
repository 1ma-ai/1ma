// The decisions of scripts/release-linux.mjs, kept free of process and network
// access so they can be tested.

import path from "node:path";

export const EXIT = Object.freeze({
  done: 0,
  refused: 2,
  returned: 10,
  notRestored: 11,
  notPrepared: 12,
  usage: 64,
  recordUnreadable: 65,
  recordIo: 74,
  busy: 75,
});

// Ends the run with this exit code and message; nothing is undone or written.
export class Stop extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.code = code;
  }
}

const usage = (message) => new Stop(EXIT.usage, message);

const SHA = /^[0-9a-f]{40}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WORKFLOW = /^[A-Za-z0-9._-]+\.ya?ml$/;

const ONE = { commit: SHA, attempt: ID, "retry-of": ID, workflow: WORKFLOW, record: /^\/.+$/ };
const MANY = { add: ID, "build-job": /\S/ };

export function parseArgs(argv) {
  const one = {};
  const many = { add: [], "build-job": [] };
  const refs = [];
  let allowOlder = false;
  for (const arg of argv) {
    if (!arg.startsWith("-")) {
      refs.push(arg);
      continue;
    }
    if (arg === "--allow-older") {
      allowOlder = true;
      continue;
    }
    const [, name, value] = /^--([a-z-]+)=(.*)$/s.exec(arg) ?? [];
    const pattern = Object.hasOwn(ONE, name ?? "") ? ONE[name] : MANY[name];
    if (!(pattern instanceof RegExp)) throw usage(`unknown option ${arg}`);
    if (!pattern.test(value)) throw usage(`--${name} does not take ${JSON.stringify(value)}`);
    if (Object.hasOwn(MANY, name)) many[name].push(value);
    else if (Object.hasOwn(one, name)) throw usage(`--${name} is given twice`);
    else one[name] = value;
  }
  if (refs.length + (one.commit === undefined ? 0 : 1) > 1)
    throw usage("expected at most one commit");
  // Another workflow that succeeded as a whole says nothing about the tests.
  if (one.workflow !== undefined && many["build-job"].length === 0)
    throw usage("--workflow needs --build-job");
  return {
    ref: one.commit ?? refs[0] ?? "origin/main",
    attempt: one.attempt ?? null,
    retryOf: one["retry-of"] ?? null,
    workflow: one.workflow ?? "ci.yml",
    record: one.record ?? null,
    buildJobs: many["build-job"].length === 0 ? null : many["build-job"],
    add: [...new Set(many.add)],
    allowOlder,
  };
}

// What a running plugin never reads. Any other path outside plugins/ counts as a change of every
// plugin. `.bb` lists the plugins of the repository: a new one there is not a change of the others.
const APART = new Set([
  ".bb",
  ".github",
  "design",
  "desktop",
  "docs",
  "e2e",
  "marketplace",
  "scripts",
]);

export function changesPlugin(directory, changedPaths) {
  return changedPaths.some((file) => {
    if (file.startsWith(`${directory}/`)) return true;
    const [first, ...rest] = file.split("/");
    if (first === "plugins" || APART.has(first)) return false;
    return rest.length > 0 || !/\.md$|^LICENSE/.test(first);
  });
}

// `<root>/<commit>/<directory>`, or null for a folder this release did not make.
export function releaseFolder(rootDir, root) {
  const [commit, ...rest] = path.relative(root, rootDir ?? "/").split("/");
  return SHA.test(commit) && rest.length > 0 ? { commit, directory: rest.join("/") } : null;
}

// Every reason not to install, the deciding one first. `flag` lets the run pass it.
export function refusals({ verdict, contains, failure, managed, options }) {
  const found = [];
  if (verdict !== "green")
    found.push({ cause: "refused", reason: `its build on main is ${verdict}, not green` });
  if (!contains && !options.allowOlder)
    found.push({
      cause: "superseded",
      reason: "it does not contain the installed commit",
      flag: "--allow-older",
    });
  if (failure !== null && options.retryOf !== failure.id)
    found.push({
      cause: "already_failed",
      reason: `attempt ${failure.id} of it ended ${failure.outcome ?? failure.phase}`,
      flag: `--retry-of=${failure.id}`,
    });
  if (managed.length > 0)
    found.push({
      cause: "blocked",
      reason: `${managed.join(", ")} installed from git or npm; remove it with \`1ma plugin remove <id>\` (its settings are deleted), then pass --add=<id>`,
    });
  return found;
}

// Where a changed plugin goes when the attempt fails: the folder of the last verified release,
// else the one it ran from, else nowhere (this attempt brought it).
export function returnFolder(id, verified, before) {
  return verified?.plugins[id] ?? before[id] ?? null;
}

// Release folders nothing refers to, beyond the newest three.
export function foldersToDelete({ folders, used, root }) {
  const kept = new Set(used.map((dir) => releaseFolder(dir, root)?.commit));
  const newest = folders.toSorted((a, b) => b.madeAt - a.madeAt).slice(0, 3);
  for (const folder of newest) kept.add(folder.commit);
  return folders.map(({ commit }) => commit).filter((commit) => !kept.has(commit));
}

export function outputTail(output) {
  return output
    .replace(/(https?:\/\/)[^\s/@]+@/gi, "$1")
    .trim()
    .split("\n")
    .slice(-40)
    .join("\n")
    .slice(-4000);
}
