// One release: every commit is installed from a folder of its own, checked, and returned to the
// last verified release when it fails. The record says what was started before it is done, so the
// next run and the release plugin can tell what an interrupted one left behind.

import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pluginId } from "../plugin-id.mjs";
import {
  EXIT,
  Stop,
  changesPlugin,
  foldersToDelete,
  outputTail,
  refusals,
  releaseFolder,
  returnFolder,
} from "../release-linux.mjs";
import { readBuildVerdict, runJobsPath, workflowRunsPath } from "./build-verdict.mjs";
import { responseMessage, splitIncluded } from "./gh-response.mjs";
import {
  blockingFailure,
  installedCommits,
  isAccepted,
  livePlugins,
  matchesServer,
  parseRecord,
  pluginsToInstall,
  retainedAttempts,
  serverAt,
} from "./install-record.mjs";

const JOBS_FILE = "scripts/release-jobs.json";
const TMP = ".tmp-";
const START_MS = 60_000;
const UNSETTLED = new Set(["queued", "running", "cancelling"]);

const now = () => new Date().toISOString();
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const short = (sha) => sha.slice(0, 7);
const find = (plugins, id) => plugins.find((plugin) => plugin.id === id);
const describe = (plugins) =>
  plugins.map((p) => `${p.id} ${p.state} in ${p.rootDir}`).join(", ") || "none listed";

// An install or a check that did not work: the attempt fails and its plugins go back.
class Failure extends Error {
  constructor(cause, message) {
    super(message);
    this.failed = cause;
  }
}

function syncFolder(directory) {
  const handle = openSync(directory, "r");
  try {
    fsyncSync(handle);
  } finally {
    closeSync(handle);
  }
}

export async function release(context) {
  const { commit, options, repo, github, git, env, legacy, bb, heavy, settleMs, log } = context;
  const root = realpathSync(path.dirname(context.record));
  const recordFile = path.join(root, path.basename(context.record));
  const owned = [root, legacy, ...(existsSync(legacy) ? [realpathSync(legacy)] : [])];

  const run = (command, args, more = {}) => {
    const result = spawnSync(command, args, {
      encoding: "utf8",
      env,
      maxBuffer: 64 * 1024 * 1024,
      ...more,
    });
    return {
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      output: `${result.stdout ?? ""}${result.stderr ?? ""}${result.error?.message ?? ""}`,
    };
  };
  const gitOutput = (...args) => {
    const result = git(repo, ...args);
    if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
    return result.stdout;
  };
  const isAncestor = (ancestor, descendant) =>
    git(repo, "merge-base", "--is-ancestor", ancestor, descendant).status === 0;

  // ---- the record

  function readRecord() {
    let json;
    try {
      json = readFileSync(recordFile, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Stop(EXIT.recordIo, `cannot read ${recordFile}: ${error.message}`);
    }
    if (parseRecord(json) === null)
      throw new Stop(
        EXIT.recordUnreadable,
        `${recordFile} is not a record this release can read (a newer release may have written it). Nothing was changed. To start a new one from what the server runs, move the file away and run the release again.`,
      );
    return JSON.parse(json);
  }

  // The parsed JSON is changed in place, so fields of a newer release survive.
  function save(record) {
    const json = `${JSON.stringify(record, null, 2)}\n`;
    if (parseRecord(json) === null) throw new Error("the release would write an unreadable record");
    const next = `${recordFile}.next`;
    try {
      const handle = openSync(next, "w", 0o600);
      try {
        writeFileSync(handle, json);
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
      renameSync(next, recordFile);
      syncFolder(root);
    } catch (error) {
      throw new Stop(EXIT.recordIo, `cannot write ${recordFile}: ${error.message}`, {
        cause: error,
      });
    }
  }

  // ---- the server

  // bb installs in the background, one at a time, and goes on when the command that asked is gone.
  function settled() {
    const until = Date.now() + settleMs;
    for (;;) {
      const listed = run(bb, ["plugin", "install-jobs", "--json"]);
      let jobs = null;
      try {
        jobs = listed.status === 0 ? JSON.parse(listed.stdout).jobs : null;
      } catch {}
      if (Array.isArray(jobs) && !jobs.some((job) => UNSETTLED.has(job.state))) return true;
      if (Date.now() >= until) return false;
      sleep(Math.min(1000, settleMs));
    }
  }

  function readServer() {
    if (!settled()) return null;
    const until = Date.now() + Math.min(START_MS, settleMs);
    for (;;) {
      const listed = run(bb, ["plugin", "list", "--json"]);
      const live = listed.status === 0 ? livePlugins(listed.stdout, owned) : null;
      const starting =
        live !== null &&
        JSON.parse(listed.stdout).plugins.some(
          ({ id, enabled, status }) => enabled && status === "starting" && ids.includes(id),
        );
      if ((live !== null && !starting) || Date.now() >= until) return live;
      sleep(Math.min(500, settleMs));
    }
  }

  // ---- what the commit holds

  const repository = JSON.parse(gitOutput("show", `${commit}:.bb/plugins.json`)).plugins.map(
    ({ source }) => {
      const directory = path.posix.normalize(source);
      const manifest = JSON.parse(gitOutput("show", `${commit}:${directory}/package.json`));
      return { id: pluginId(manifest.name), directory };
    },
  );
  const ids = repository.map(({ id }) => id);
  const directoryOf = new Map(repository.map(({ id, directory }) => [id, directory]));
  const folderOf = (id) => path.join(root, commit, directoryOf.get(id));

  const changes = new Map();
  function changedSince(from) {
    if (!changes.has(from)) {
      const diff = git(repo, "diff", "--no-renames", "--name-only", "-z", from, commit);
      changes.set(from, diff.status === 0 ? diff.stdout.split("\0").filter(Boolean) : null);
    }
    return changes.get(from);
  }

  // The plugin runs from this commit's folder, or from an older one with the same plugin in it.
  function atTarget({ id, rootDir }) {
    const folder = releaseFolder(rootDir, root);
    if (folder === null || folder.directory !== directoryOf.get(id) || !existsSync(rootDir))
      return false;
    const changed = changedSince(folder.commit);
    return changed !== null && !changesPlugin(folder.directory, changed);
  }

  // ---- before anything is written

  const { add } = options;
  const unknown = add.filter((id) => !ids.includes(id));
  if (unknown.length > 0)
    throw new Stop(
      EXIT.usage,
      `--add names plugins this release does not have: ${unknown.join(", ")}`,
    );
  if (options.buildJobs !== null) {
    const file = git(repo, "show", `${commit}:${JOBS_FILE}`);
    if (file.status !== 0)
      throw new Stop(EXIT.usage, `--build-job needs ${JOBS_FILE}, the jobs that must be green`);
    const missing = JSON.parse(file.stdout).filter((job) => !options.buildJobs.includes(job));
    if (missing.length > 0)
      throw new Stop(EXIT.usage, `--build-job must also name ${missing.join("; ")}`);
  }

  let record = readRecord();
  const id =
    options.attempt ??
    `manual-${now()
      .replace(/[^0-9]/g, "")
      .slice(0, 14)}-${process.pid.toString(36)}`;
  const same = record?.attempts?.find((attempt) => attempt.id === id);
  if (same !== undefined)
    throw new Stop(EXIT.usage, `attempt ${id} already ${same.outcome ?? same.phase}`);
  const first = readServer();
  if (first === null) {
    const reason = "the server does not list its plugins or is still installing one";
    if (record === null) throw new Stop(EXIT.busy, reason);
    begin();
    end("not_run", { cause: "install_pending", reason });
    return EXIT.busy;
  }
  // Also when this run is refused below: nothing else ends what a killed one left.
  if (record !== null && endLeftovers()) save(record);
  const builtIn = first.filter((p) => add.includes(p.id) && p.source === "builtin");
  if (builtIn.length > 0)
    throw new Stop(
      EXIT.usage,
      `built into the app and updated with it: ${builtIn.map((p) => p.id).join(", ")}`,
    );
  const isOurs = (plugin) =>
    ids.includes(plugin.id) && plugin.source !== "builtin" && plugin.source !== "outside";
  const cut = Object.keys(record?.plugins ?? {}).some(
    (plugin) => ids.includes(plugin) && record.plugins[plugin].cut === true && !find(first, plugin),
  );
  if (!first.some(isOurs) && add.length === 0 && !cut)
    throw new Stop(
      EXIT.usage,
      `this server has no plugin of this release; name the ones to install with --add=<id>: ${ids.join(", ")}`,
    );
  if (record === null) record = bootstrap(first.filter(isOurs));

  // Without a record: plugins of the old shared tree are of an unknown commit, because that tree
  // was checked out before they were installed. The newest commit known is the one to go on from,
  // and it stays known while the plugins move.
  function bootstrap(listed) {
    const plugins = {};
    for (const plugin of listed) {
      const folder = releaseFolder(plugin.rootDir, root);
      plugins[plugin.id] =
        folder === null
          ? { commit: null, rootDir: null }
          : { commit: folder.commit, rootDir: plugin.rootDir };
    }
    if (listed.length === 0)
      for (const plugin of add) plugins[plugin] = { commit: null, rootDir: null };
    const head = existsSync(legacy) ? git(legacy, "rev-parse", "HEAD").stdout.trim() : "";
    const known = Object.values(plugins).flatMap((entry) => entry.commit ?? []);
    if (head !== "" && isAncestor(head, "origin/main")) known.push(head);
    return {
      plugins,
      baseline: newest(known) ?? known[0] ?? commit,
      verified: null,
      attempts: [],
    };
  }

  // ---- the attempt

  // The commit that contains all the others.
  function newest(commits) {
    return commits.find((sha) => commits.every((other) => isAncestor(other, sha))) ?? null;
  }

  function endLeftovers() {
    const leftovers = (record.attempts ?? []).filter((entry) => entry.phase !== "ended");
    for (const left of leftovers) {
      const changed = left.phase === "installing";
      Object.assign(left, {
        phase: "ended",
        endedAt: now(),
        outcome: changed ? "interrupted" : "not_run",
        cause: changed ? null : "interrupted",
        reason: "the release stopped before it ended",
      });
    }
    return leftovers.length > 0;
  }

  function begin() {
    endLeftovers();
    record.attempts ??= [];
    record.attempts.push({
      id,
      commit,
      from: newest(installedCommits(parseRecord(JSON.stringify(record)))),
      startedAt: now(),
      endedAt: null,
      phase: "preparing",
      outcome: null,
      cause: null,
      plugins: [],
      reason: null,
      restoredTo: null,
    });
    save(record);
  }

  // An entry or a receipt is changed field by field, so those of a newer release stay in it.
  function setEntry(plugin, value) {
    record.plugins[plugin] = {
      ...record.plugins[plugin],
      cut: undefined,
      ...value,
    };
  }

  begin();
  const attempt = record.attempts.at(-1);
  const installed = installedCommits(parseRecord(JSON.stringify(record)));
  const failure = blockingFailure(parseRecord(JSON.stringify(record)), commit);
  for (const name of readdirSync(root).filter((entry) => entry.startsWith(TMP)))
    rmSync(path.join(root, name), { recursive: true, force: true });

  function end(outcome, { cause = null, reason = null, restoredTo = null } = {}) {
    Object.assign(record.attempts.at(-1), {
      phase: "ended",
      endedAt: now(),
      outcome,
      cause,
      reason,
      restoredTo,
    });
    const kept = new Set(
      retainedAttempts(parseRecord(JSON.stringify(record)), {
        now: Date.now(),
        contains: (descendant, ancestor) => isAncestor(ancestor, descendant),
      }).map((entry) => entry.id),
    );
    record.attempts = record.attempts.filter((entry) => kept.has(entry.id));
    save(record);
    log(
      `${outcome}${cause === null ? "" : ` (${cause})`}: ${short(commit)}, attempt ${id}${reason === null ? "" : `\n${reason}`}`,
    );
  }

  // ---- refusals

  const get = async (request) => {
    const url =
      request.op === "workflowRuns"
        ? workflowRunsPath(request.repo, request.workflow, request.sha)
        : runJobsPath(request.repo, request.runId);
    const answer = run("gh", ["api", "--include", url]);
    const response = splitIncluded(answer.stdout);
    if (response === null) return { status: "error", message: outputTail(answer.output) };
    if (response.httpStatus === 404) return { status: "missing" };
    return response.httpStatus < 300
      ? { status: "ok", body: response.body }
      : {
          status: "error",
          message: `${response.httpStatus} ${responseMessage(response.body)}`,
        };
  };
  let verdict;
  try {
    verdict = await readBuildVerdict(get, {
      repo: github,
      workflow: options.workflow,
      sha: commit,
      buildJobs: options.buildJobs,
    });
  } catch (error) {
    end("not_run", { cause: "github", reason: error.message });
    return EXIT.busy;
  }
  const refused = refusals({
    verdict,
    contains: installed.every((sha) => isAncestor(sha, commit)),
    failure,
    managed: first.filter((p) => ids.includes(p.id) && p.source === "managed").map((p) => p.id),
    options,
  });
  if (refused.length > 0) {
    const passes = refused.map(({ flag }) => flag);
    const lines = refused.map(({ reason, flag }) => `- ${reason}${flag ? ` (${flag})` : ""}`);
    if (passes.every(Boolean))
      lines.push(
        `To install it all the same, stop automatic releases and add ${passes.join(" ")}.`,
      );
    end("not_run", { cause: refused[0].cause, reason: lines.join("\n") });
    return EXIT.refused;
  }

  // ---- the folder of the commit

  const select = (live) =>
    pluginsToInstall({
      record: parseRecord(JSON.stringify(record)),
      live,
      repository: ids,
      changed: [],
      add,
      target: commit,
      atTarget,
    });
  // Read again after the folder is made, which can take minutes.
  let live = first;
  let selected = select(live);
  if (selected.length > 0 && !existsSync(path.join(root, commit))) {
    // A killed run can leave its install working in its own folder.
    const making = path.join(root, `${TMP}${commit}-${id}`);
    const step = (command, args, more) => {
      const result = run(command, args, more);
      if (result.status !== 0)
        throw Object.assign(
          new Error(`${command} exited ${result.status}\n${outputTail(result.output)}`),
          { status: result.status, queue: command === heavy },
        );
    };
    const unpack = (from, sha, to) => {
      mkdirSync(to, { recursive: true });
      const archive = `${making}.tar`;
      step("git", ["-C", from, "archive", "--format=tar", `--output=${archive}`, sha]);
      step("tar", ["-xf", archive, "-C", to]);
      rmSync(archive);
    };
    try {
      unpack(repo, commit, making);
      for (const line of gitOutput("ls-tree", "-r", "-z", commit).split("\0")) {
        const [, sha, directory] = /^160000 commit ([0-9a-f]{40})\t(.+)$/s.exec(line) ?? [];
        if (sha !== undefined)
          unpack(path.join(repo, directory), sha, path.join(making, directory));
      }
      step(heavy, ["--wait", "300", "corepack", "pnpm", "install", "--frozen-lockfile", "--prod"], {
        cwd: making,
      });
      step("sync", ["-f", making]);
      renameSync(making, path.join(root, commit));
      syncFolder(root);
    } catch (error) {
      const reason = outputTail(error.message);
      if (error.queue && (error.status === 75 || error.status === 78)) {
        end("not_run", { cause: "resources", reason });
        return EXIT.busy;
      }
      end("failed", { cause: "prepare", reason });
      return EXIT.notPrepared;
    }
  }

  // ---- install and check

  if (selected.length > 0) {
    live = readServer();
    if (live === null) {
      end("not_run", { cause: "install_pending", reason: "the server's plugins cannot be read" });
      return EXIT.busy;
    }
    selected = select(live);
  }
  // A cut move leaves the plugin unlisted or in the folder it was moving to. The newest attempt
  // that knew the plugin says, if it did not finish, which folder the plugin was in (null: it was
  // not installed) and whether it ran. Attempts of commits without the plugin do not know it.
  function unfinished(plugin) {
    const knew = record.attempts.findLast(
      (entry) => entry.before?.[plugin] !== undefined || entry.ran?.[plugin] !== undefined,
    );
    return ["interrupted", "not_restored"].includes(knew?.outcome) ? knew : undefined;
  }
  const wasCut = (plugin) => {
    const there = find(live, plugin);
    return (
      there === undefined || (record.plugins[plugin]?.cut === true && there.source !== "outside")
    );
  };
  // A new plugin listed by now may already have settings a person entered: it counts as installed.
  const folderBefore = (plugin) =>
    (wasCut(plugin) ? unfinished(plugin)?.before?.[plugin] : undefined) ??
    find(live, plugin)?.rootDir ??
    null;
  const before = Object.fromEntries(selected.map((p) => [p, folderBefore(p)]));
  const ranBefore = (plugin) => {
    const there = find(live, plugin);
    if (!selected.includes(plugin) && (there === undefined || !isOurs(there))) return false;
    return there?.state === "running" || unfinished(plugin)?.ran?.[plugin] === true;
  };
  const ran = Object.fromEntries(ids.map((p) => [p, ranBefore(p)]));
  const entriesBefore = structuredClone(record.plugins);
  // The return also covers what a cut move left, when this run fails before it gets there. A new
  // plugin has nowhere to return to: its install stays cut, for the next run to finish.
  const moved = new Set(selected.filter((p) => wasCut(p) && before[p] !== null));

  // Moves a plugin to a folder, or loads it again where it is. What bb then lists is the result.
  function move(plugin, folder, { returning = false } = {}) {
    const listed = readServer();
    if (listed === null) return "the server's plugins cannot be read";
    const current = find(listed, plugin);
    // A person may have installed a cut plugin before the retry reached it.
    if (returning && current?.source === "outside" && current.rootDir !== folder)
      return describe([current]);
    if (!returning) {
      // A person can install or start it while this run works.
      before[plugin] ??= current?.rootDir ?? null;
      ran[plugin] ||= current?.state === "running";
    }
    const stays = ran[plugin];
    setEntry(plugin, { commit: null, rootDir: null, cut: true });
    save(record);
    const result =
      current?.rootDir === folder
        ? run(bb, ["plugin", "reload", plugin], { timeout: settleMs })
        : run(bb, ["plugin", "install", folder, "--yes"], { timeout: settleMs });
    const after = readServer();
    if (after === null) return "the server did not finish installing it";
    const there = find(after, plugin);
    if (there?.rootDir === folder && isAccepted(there, stays)) return null;
    const seen =
      there === undefined
        ? "it is not listed"
        : isAccepted(there) && !isAccepted(there, stays)
          ? `it ran before and is ${there.state} in ${there.rootDir}`
          : `it is ${there.state} in ${there.rootDir}`;
    return `${seen}\n${outputTail(result.output)}`.trim();
  }

  let failed;
  try {
    attempt.ran = ran;
    if (selected.length > 0) {
      Object.assign(attempt, { phase: "installing", plugins: selected, before });
      save(record);
    }
    for (const plugin of selected) {
      moved.add(plugin);
      const problem = move(plugin, folderOf(plugin));
      if (problem !== null) throw new Failure("install", `${plugin}: ${problem}`);
      setEntry(plugin, { commit, rootDir: folderOf(plugin) });
      save(record);
      log(`${plugin}: installed from ${folderOf(plugin)}`);
    }
    const after = readServer();
    const expected =
      after === null
        ? null
        : serverAt({
            repository: ids,
            live: after,
            atTarget,
            installed: selected,
            ran: ids.filter((p) => ran[p]),
          });
    if (expected === null)
      throw new Failure(
        "check",
        after === null
          ? "the server's plugins cannot be read"
          : `the plugins do not all run from ${short(commit)}: ${describe(after.filter(isOurs))}`,
      );
    for (const plugin of Object.keys(record.plugins))
      if (expected[plugin] === undefined) delete record.plugins[plugin];
    for (const [plugin, rootDir] of Object.entries(expected)) setEntry(plugin, { commit, rootDir });
    record.verified = {
      ...record.verified,
      commit,
      plugins: expected,
      repository: ids,
      at: now(),
      attempt: id,
    };
    record.baseline = commit;
    end("done", { reason: summary(after) });
    deleteFolders(after);
    return EXIT.done;
  } catch (error) {
    if (!(error instanceof Failure)) throw error;
    failed = error;
  }

  function summary(after) {
    const lines = [
      selected.length === 0
        ? "no plugin on this server changed"
        : `installed: ${selected.join(", ")}`,
    ];
    const outside = after.filter((p) => ids.includes(p.id) && p.source === "outside");
    for (const p of outside)
      lines.push(`${p.id} runs from ${p.rootDir}, outside this release; --add=${p.id} takes it`);
    const gone = after.filter((p) => p.source === "path" && !ids.includes(p.id));
    for (const p of gone)
      lines.push(`${p.id} is no longer in this release and still runs from ${p.rootDir}`);
    return lines.join("\n");
  }

  function deleteFolders(after) {
    try {
      const folders = readdirSync(root)
        .filter((name) => /^[0-9a-f]{40}$/.test(name))
        .map((name) => ({ commit: name, madeAt: statSync(path.join(root, name)).ctimeMs }));
      const used = [
        ...after.map((p) => p.rootDir),
        ...Object.values(record.plugins).map((entry) => entry.rootDir),
        ...Object.values(record.verified.plugins),
      ].filter((dir) => dir !== null);
      for (const name of foldersToDelete({ folders, used, root }))
        rmSync(path.join(root, name), { recursive: true, force: true });
    } catch (error) {
      log(`old release folders were not deleted: ${error.message}`);
    }
  }

  // ---- the return

  const { verified } = record;
  const problems = [];
  for (const plugin of [...moved].toReversed()) {
    const folder = returnFolder(plugin, verified, before);
    const current = readServer();
    if (current === null) {
      problems.push(`${plugin}: the server's plugins cannot be read`);
      continue;
    }
    const there = find(current, plugin);
    if (folder === null) {
      if (there?.rootDir === folderOf(plugin)) run(bb, ["plugin", "remove", plugin, "--yes"]);
      delete record.plugins[plugin];
    } else if (there === undefined) {
      problems.push(`${plugin}: no longer installed, not brought back`);
      continue;
    } else {
      const back = there.rootDir === folder && isAccepted(there, ran[plugin]);
      const problem = back ? null : move(plugin, folder, { returning: true });
      if (problem !== null) {
        problems.push(`${plugin}: not back in ${folder}, ${problem}`);
        continue;
      }
      if (verified?.plugins[plugin] === folder)
        setEntry(plugin, { commit: verified.commit, rootDir: folder });
      else if (entriesBefore[plugin] === undefined || entriesBefore[plugin].cut === true)
        delete record.plugins[plugin];
      else record.plugins[plugin] = entriesBefore[plugin];
    }
    if (Object.keys(record.plugins).length === 0)
      record.plugins[plugin] = { commit: null, rootDir: null };
    save(record);
  }
  const last = readServer();
  for (const plugin of last === null ? [] : moved) {
    const folder = returnFolder(plugin, verified, before);
    const there = find(last, plugin);
    const back =
      (there?.rootDir ?? null) === folder &&
      (there === undefined || isAccepted(there, ran[plugin]));
    if (!back && !problems.some((p) => p.startsWith(`${plugin}:`)))
      problems.push(`${plugin}: ${describe([there].filter(Boolean))}, expected ${folder}`);
  }
  for (const plugin of ids.filter((p) => ran[p] && !moved.has(p))) {
    const there = last === null ? undefined : find(last, plugin);
    if (there !== undefined && !isAccepted(there, true))
      problems.push(`${plugin}: it ran before and is ${there.state} in ${there.rootDir}`);
  }
  if (last === null) problems.push("the server's plugins cannot be read");
  else if (verified === null) problems.push("there is no verified release to return to yet");
  else if (!matchesServer(verified, last))
    problems.push(
      `the server differs from ${short(verified.commit)}: ${describe(last.filter(isOurs))}`,
    );
  if (problems.length > 0) {
    end("not_restored", { reason: [failed.message, ...problems].join("\n") });
    return EXIT.notRestored;
  }
  end("failed", { cause: failed.failed, reason: failed.message, restoredTo: verified.commit });
  return EXIT.returned;
}
