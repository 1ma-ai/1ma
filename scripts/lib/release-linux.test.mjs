import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import {
  Stop,
  changesPlugin,
  foldersToDelete,
  outputTail,
  parseArgs,
  refusals,
  releaseFolder,
  returnFolder,
} from "./release-linux.mjs";
import {
  livePlugins,
  matchesServer,
  parseRecord,
  pluginsToInstall,
  recordPath,
} from "./release/install-record.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const A = "a".repeat(40);
const B = "b".repeat(40);

test("arguments are data: unknown, malformed and repeated ones are refused", () => {
  assert.deepEqual(parseArgs([]), {
    ref: "origin/main",
    attempt: null,
    retryOf: null,
    workflow: "ci.yml",
    record: null,
    buildJobs: null,
    add: [],
    allowOlder: false,
  });
  const full = parseArgs([
    `--commit=${A}`,
    "--attempt=a-1",
    "--retry-of=a-0",
    "--record=/r/record.json",
    "--workflow=ci.yml",
    "--build-job=Lint, test",
    "--build-job=Files",
    "--add=x",
    "--add=x",
    "--allow-older",
  ]);
  assert.equal(full.ref, A);
  assert.deepEqual(full.buildJobs, ["Lint, test", "Files"]);
  assert.deepEqual(full.add, ["x"]);
  for (const argv of [
    ["--replace-managed"],
    ["--add="],
    ["--add"],
    ["--attempt=../x"],
    ["--commit=main"],
    ["--record=rel"],
    ["--workflow=../../x"],
    ["--attempt=a", "--attempt=b"],
    ["main", "other"],
    ["main", `--commit=${A}`],
    ["--constructor=x"],
  ])
    assert.throws(
      () => parseArgs(argv),
      (error) => error instanceof Stop && error.code === 64,
      argv.join(" "),
    );
});

const changed = (...files) => changesPlugin("plugins/a", files);

test("a plugin changes with its own folder and with what every plugin shares", () => {
  assert.equal(changed("plugins/a/server.ts"), true);
  assert.equal(changed("plugins/ab/server.ts", "plugins/b/server.ts"), false);
  assert.equal(changed("pnpm-lock.yaml"), true);
  assert.equal(changed("shared/x.md"), true);
  assert.equal(
    changed("docs/x.md", "README.md", "LICENSE", "scripts/x.mjs", ".github/workflows/ci.yml"),
    false,
  );
});

test("only a folder of a commit is a release folder", () => {
  assert.deepEqual(releaseFolder(`/r/${A}/plugins/a`, "/r"), {
    commit: A,
    directory: "plugins/a",
  });
  for (const dir of [`/r/${A}`, "/r/.tree-x/plugins/a", `/other/${A}/plugins/a`, null])
    assert.equal(releaseFolder(dir, "/r"), null);
});

test("every reason to refuse is named, the deciding one first, with the flag that passes it", () => {
  const options = parseArgs([]);
  const failure = { id: "x-1", outcome: "failed", phase: "ended" };
  const all = { verdict: "red", contains: false, failure, managed: ["a"], options };
  assert.deepEqual(
    refusals(all).map(({ cause, flag }) => [cause, flag]),
    [
      ["refused", undefined],
      ["superseded", "--allow-older"],
      ["already_failed", "--retry-of=x-1"],
      ["blocked", undefined],
    ],
  );
  const passed = parseArgs(["--allow-older", "--retry-of=x-1"]);
  assert.deepEqual(refusals({ ...all, verdict: "green", managed: [], options: passed }), []);
  const stale = parseArgs(["--retry-of=x-0"]);
  assert.equal(
    refusals({ ...all, verdict: "green", contains: true, managed: [], options: stale }).length,
    1,
  );
});

test("a changed plugin returns to the verified release, else to where it was, else nowhere", () => {
  const verified = { plugins: { a: "/v/a" } };
  assert.equal(returnFolder("a", verified, { a: "/old/a" }), "/v/a");
  assert.equal(returnFolder("b", verified, { b: "/old/b" }), "/old/b");
  assert.equal(returnFolder("b", null, { b: null }), null);
});

test("folders in use and the newest three stay", () => {
  const folders = ["1", "2", "3", "4", "5"].map((n, i) => ({ commit: n.repeat(40), madeAt: i }));
  assert.deepEqual(
    foldersToDelete({ folders, used: [`/r/${"1".repeat(40)}/plugins/a`, "/x"], root: "/r" }),
    ["2".repeat(40)],
  );
});

test("a reason keeps the end of the output, without credentials", () => {
  const tail = outputTail(`${"x\n".repeat(100)}https://user:pw@example.test/a`);
  assert.equal(tail.split("\n").length, 40);
  assert.match(tail, /https:\/\/example\.test\/a$/);
});

// The record rules this release added to the shared module.

const entry = (id, rootDir, more = {}) => ({
  id,
  rootDir,
  source: `path:${rootDir}`,
  status: "running",
  statusDetail: null,
  enabled: true,
  ...more,
});
const list = (...plugins) => livePlugins(JSON.stringify({ plugins }), ["/r", "/old"]);

test("a plugin that runs from elsewhere belongs to someone else until it is added", () => {
  const live = list(entry("a", "/r/x/a"), entry("b", "/release-2/b"), entry("c", "/rx/c"));
  assert.deepEqual(
    live.map((p) => p.source),
    ["path", "outside", "outside"],
  );
  assert.equal(matchesServer({ plugins: { a: "/r/x/a" }, repository: ["a", "b"] }, live), true);
  assert.equal(
    matchesServer({ plugins: { a: "/r/x/a", b: "/r/x/b" }, repository: ["a", "b"] }, live),
    false,
  );
  const cut = {
    a: { commit: A, rootDir: "/r/x/a" },
    b: { commit: null, rootDir: null, cut: true },
  };
  const record = parseRecord(JSON.stringify({ plugins: cut, baseline: A }));
  const choose = (add) =>
    pluginsToInstall({
      record,
      live,
      repository: ["a", "b"],
      changed: [],
      add,
      target: A,
      atTarget: () => true,
    });
  assert.deepEqual(choose([]), []);
  assert.deepEqual(choose(["b"]), ["b"]);
});

test("only a cut install brings an unlisted plugin back", () => {
  const plugins = {
    a: { commit: null, rootDir: null, cut: true },
    b: { commit: null, rootDir: null },
    c: { commit: A, rootDir: "/r/x/c" },
  };
  assert.deepEqual(
    pluginsToInstall({
      record: parseRecord(JSON.stringify({ plugins, baseline: A })),
      live: [],
      repository: ["a", "b", "c", "d"],
      changed: [],
      add: ["d"],
      target: B,
      atTarget: () => false,
    }),
    ["a", "d"],
  );
});

test("each repository has a record of its own", () => {
  const env = { HOME: "/home/u" };
  assert.equal(recordPath(env), "/home/u/.local/share/1ma/releases/record.json");
  assert.equal(recordPath(env, "x/other"), "/home/u/.local/share/1ma/releases-other/record.json");
  assert.equal(recordPath({}), null);
});

test("the jobs a release needs are jobs CI runs on every push to main", () => {
  const jobs = JSON.parse(readFileSync(path.join(root, "scripts/release-jobs.json"), "utf8"));
  const workflow = parse(readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
  const always = Object.values(workflow.jobs)
    .filter((job) => job.if === undefined && job.needs === undefined)
    .map((job) => job.name);
  assert.deepEqual(jobs, always);
});

test("the release needs nothing but Node and files of its tree", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    assert.ok(existsSync(file), file);
    const source = readFileSync(file, "utf8");
    for (const [, name] of source.matchAll(/^(?:import|export)\b[^;]*?from "([^"]+)";/gms)) {
      if (name.startsWith(".")) visit(path.resolve(path.dirname(file), name));
      else assert.ok(builtinModules.includes(name.replace(/^node:/, "")), `${file}: ${name}`);
    }
    assert.doesNotMatch(source, /\bimport\(/);
  };
  visit(path.join(root, "scripts/release-linux.mjs"));
  assert.ok(seen.size >= 6);
});
