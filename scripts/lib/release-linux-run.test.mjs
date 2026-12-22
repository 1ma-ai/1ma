import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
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
  writeFileSync(file("open"), JSON.stringify({ ...record("open"), later: { x: 1 } }));
  commit("open", { a: "2" });
  exits(release("open"), 0);
  assert.deepEqual(record("open").later, { x: 1 });

  const { log } = server();
  writeFileSync(file("open"), '{"attempts": null}');
  commit("open", { a: "3" });
  exits(release("open"), 65, /not a record/);
  assert.equal(readFileSync(file("open"), "utf8"), '{"attempts": null}');
  assert.deepEqual(server().log, log);
});
