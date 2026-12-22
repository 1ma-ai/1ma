import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { exits, setup, test } from "./release-linux-harness.mjs";

test("a release installs its plugins from a folder of the commit and records it", (t) => {
  const { commit, at, folder, record, release, running, git } = setup(t);
  const sha = commit("open", { a: "1", b: "1" });
  exits(release("open"), 64, /no plugin of this release/);
  exits(release("open", "--add=c"), 64, /does not have: c/);
  exits(release("open", "--add=a", "--add=b"), 0);
  const plugins = { a: folder("open", sha, "a"), b: folder("open", sha, "b") };
  assert.deepEqual(running(), plugins);
  const { verified, attempts, baseline } = record("open");
  assert.deepEqual([verified.commit, verified.plugins, baseline], [sha, plugins, sha]);
  assert.deepEqual(verified.repository, ["a", "b"]);
  assert.equal(attempts.at(-1).outcome, "done");
  // The checkout it was started from is not touched, and its own tree is gone.
  assert.equal(git("open-checkout", "worktree", "list").split("\n").length, 1);
  assert.deepEqual(
    readdirSync(at("data/1ma/releases-open")).toSorted(),
    [sha, "record.json"].toSorted(),
  );
});

test("the plugin's call: its attempt id, its record and its jobs", (t) => {
  const { ci, commit, file, last, release } = setup(t);
  const jobs = { files: { "scripts/release-jobs.json": '["Tests", "Files"]' } };
  const sha = commit("open", { a: "1" }, jobs);
  const call = (...more) =>
    release(
      "open",
      `--commit=${sha}`,
      `--record=${file("open")}`,
      "--workflow=ci.yml",
      "--add=a",
      ...more,
    );
  ci({ conclusion: "failure", jobs: { Tests: "success", Files: "success", Other: "failure" } });
  exits(call("--build-job=Files", "--attempt=t-1"), 64, /must also name Tests/);
  assert.equal(existsSync(file("open")), false);
  exits(call("--build-job=Files", "--build-job=Tests", "--attempt=t-1"), 0);
  assert.equal(last("open").id, "t-1");
  exits(call("--build-job=Files", "--build-job=Tests", "--attempt=t-1"), 64, /t-1 already done/);
  exits(release("open", "--record=/elsewhere/record.json"), 64, /--record must be/);
  ci({ jobs: { Tests: "failure", Files: "success" } });
  commit("open", { a: "2" }, jobs);
  exits(release("open", "--build-job=Files", "--build-job=Tests"), 2, /is red/);
  exits(release("open", "--workflow=other.yml"), 64, /--workflow needs --build-job/);
  commit("bare", { b: "1" });
  exits(release("bare", "--add=b", "--build-job=Tests"), 64, /release-jobs\.json/);
});

test("when a plugin fails, those already moved go back to the last verified release", (t) => {
  const { commit, last, record, release, running, server } = setup(t);
  const first = commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const before = running();
  const second = commit("open", { a: "2", b: "2" });
  server((s) => (s.broken = [`${second}/plugins/b`]));
  exits(release("open"), 10, /b: it is running in .*\n.*failed to start/);
  assert.deepEqual(running(), before);
  const { outcome, cause, restoredTo } = last("open");
  assert.deepEqual([outcome, cause, restoredTo], ["failed", "install", first]);
  assert.deepEqual(
    Object.values(record("open").plugins).map((entry) => entry.commit),
    [first, first],
  );
});

test("a plugin this attempt added is removed when it fails, and a removal that fails is named", (t) => {
  const { commit, last, release, running, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  const second = commit("open", { a: "1", b: "1" });
  server((s) => (s.broken = [`${second}/plugins/b`]));
  exits(release("open", "--add=b"), 10);
  assert.deepEqual(Object.keys(running()), ["a"]);
  server((s) => (s.stuck = ["b"]));
  exits(release("open", "--add=b", `--retry-of=${last("open").id}`), 11, /b: b other in/);
  assert.equal(last("open").outcome, "not_restored");
});

test("the first release takes the plugins over from the old tree", (t) => {
  const { at, commit, folder, git, last, record, release, running, server } = setup(t);
  const first = commit("open", { a: "1", b: "1" });
  git("open-checkout", "worktree", "add", "--detach", at("open-old"), first);
  const old = (id) => at("open-old/plugins", id);
  const second = commit("open", { a: "1", b: "2" });
  server(
    (s) => (s.plugins = { a: { source: `path:${old("a")}` }, b: { source: `path:${old("b")}` } }),
  );
  server((s) => (s.broken = [`${second}/plugins/b`]));
  exits(release("open"), 11, /no verified release/);
  assert.deepEqual(running(), { a: old("a"), b: old("b") });
  assert.deepEqual([last("open").from, record("open").verified], [first, null]);
  server((s) => (s.broken = []));
  exits(release("open", `--retry-of=${last("open").id}`), 0);
  assert.deepEqual(running(), { a: folder("open", second, "a"), b: folder("open", second, "b") });
});

test("a plugin the owner removes after a first release that only waited stays removed", (t) => {
  const { at, commit, git, last, record, release, running, server, tool } = setup(t);
  const first = commit("open", { a: "1", b: "1" });
  git("open-checkout", "worktree", "add", "--detach", at("open-old"), first);
  const old = (id) => ({ source: `path:${at("open-old/plugins", id)}` });
  server((s) => (s.plugins = { a: old("a"), b: old("b") }));
  tool("heavy", "#!/bin/sh\nexit 75\n");
  exits(release("open"), 75);
  assert.equal(last("open").cause, "resources");
  assert.equal(record("open").plugins.b.commit, null);
  server((s) => delete s.plugins.b);
  tool("heavy", "#!/bin/sh\nexit 0\n");
  exits(release("open"), 0);
  assert.deepEqual(Object.keys(running()), ["a"]);
});

test("without its record a release goes on from the folders the plugins run from", (t) => {
  const { commit, file, folder, record, release, running, server } = setup(t);
  const first = commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  rmSync(file("open"));
  const second = commit("open", { a: "2" });
  exits(release("open"), 0);
  assert.equal(running().a, folder("open", second, "a"));
  assert.equal(record("open").attempts.at(-1).from, first);

  rmSync(file("open"));
  server((s) => (s.plugins.a = { source: "git:https://example.test/a" }));
  exits(release("open"), 2, /a installed from git or npm/);
  assert.equal(record("open").attempts.at(-1).cause, "blocked");
});

test("an attempt that finds the server still installing is recorded", (t) => {
  const { commit, env, last, release, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  commit("open", { a: "2" });
  server((s) => (s.jobs = Array.from({ length: 1000 }, () => ({ state: "running" }))));
  const { log } = server();
  env.ONEMA_RELEASE_SETTLE_MS = "1500";
  exits(release("open", "--attempt=t-1"), 75);
  const { id, outcome, cause } = last("open");
  assert.deepEqual([id, outcome, cause], ["t-1", "not_run", "install_pending"]);
  assert.deepEqual(server().log, log);
});

test("a record that cannot be written whole stops the release and leaves the last one", (t) => {
  const { commit, file, record, release, releaseWithFullDisk, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  writeFileSync(file("open"), JSON.stringify({ ...record("open"), later: "x".repeat(400_000) }));
  const before = readFileSync(file("open"), "utf8");
  const { log } = server();
  commit("open", { a: "2" });
  exits(releaseWithFullDisk(300, "open"), 74, /cannot write/);
  assert.equal(readFileSync(file("open"), "utf8"), before);
  assert.deepEqual(server().log, log);
});

test("a fresh server keeps a readable record while it waits, and needs --add again", (t) => {
  const { commit, last, release, running, tool } = setup(t);
  commit("open", { a: "1" });
  tool("heavy", "#!/bin/sh\nexit 78\n");
  exits(release("open", "--add=a"), 75);
  assert.equal(last("open").cause, "resources");
  tool("heavy", "#!/bin/sh\nexit 137\n");
  exits(release("open"), 64);
  exits(release("open", "--add=a"), 12);
  assert.deepEqual([last("open").outcome, last("open").cause], ["failed", "prepare"]);
  tool("heavy", "#!/bin/sh\nexit 0\n");
  exits(release("open", "--add=a", `--retry-of=${last("open").id}`), 0);
  assert.deepEqual(Object.keys(running()), ["a"]);
});

test("a plugin that left the repository goes on running from its folder", (t) => {
  const { commit, folder, release, running } = setup(t);
  const first = commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  for (const text of ["2", "3", "4", "5"]) {
    commit("open", { a: text });
    exits(release("open"), 0, /b is no longer in this release/);
  }
  assert.equal(running().b, folder("open", first, "b"));
  assert.ok(existsSync(folder("open", first, "b")));
});

test("one release at a time, whichever repository it comes from", (t) => {
  const { at, command, commit, release, running, folder, tool } = setup(t);
  const sha = commit("open", { b: "1" });
  commit("other", { b: "2" });
  tool(
    "heavy",
    `#!/bin/sh
'${process.execPath}' '${command("other")}' --add=b 2> '${at("second.log")}'
echo $? > '${at("second.status")}'
`,
  );
  exits(release("open", "--add=b"), 0);
  assert.equal(readFileSync(at("second.status"), "utf8").trim(), "75");
  assert.match(readFileSync(at("second.log"), "utf8"), /busy/);
  assert.deepEqual(running(), { b: folder("open", sha, "b") });
});

test("a record it cannot read stops the release and is kept; fields it does not know stay", (t) => {
  const { commit, file, record, release, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  const known = record("open");
  known.later = { x: 1 };
  known.plugins.a.later = 2;
  known.verified.later = 3;
  writeFileSync(file("open"), JSON.stringify(known));
  const second = commit("open", { a: "2" });
  server((s) => (s.broken = [second]));
  exits(release("open"), 10);
  server((s) => (s.broken = []));
  exits(release("open", `--retry-of=${record("open").attempts.at(-1).id}`), 0);
  const { later, plugins, verified } = record("open");
  assert.deepEqual([later, plugins.a.later, verified.later], [{ x: 1 }, 2, 3]);

  const { log } = server();
  writeFileSync(file("open"), '{"attempts": null}');
  commit("open", { a: "3" });
  exits(release("open"), 65, /not a record/);
  assert.equal(readFileSync(file("open"), "utf8"), '{"attempts": null}');
  assert.deepEqual(server().log, log);
});
