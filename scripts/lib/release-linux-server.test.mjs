import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { exits, setup, test } from "./release-linux-harness.mjs";

for (const outcome of ["failed", "done"])
  test(`a commit without the cut plugin that is ${outcome} does not lose where it was`, async (t) => {
    const { commit, folder, killedRelease, last, release, running, server } = setup(t);
    commit("open", { a: "1" });
    exits(release("open", "--add=a"), 0);
    const other = commit("other", { b: "1" });
    exits(release("other", "--add=b"), 0);
    commit("open", { a: "1", b: "2" });
    server((s) => (s.killed = "b"));
    assert.equal(await killedRelease("open", "--add=b"), "SIGKILL");
    const without = commit("open", { a: "3" });
    server((s) => (s.broken = outcome === "failed" ? [without] : []));
    exits(release("open"), outcome === "failed" ? 10 : 0);
    assert.equal(last("open").outcome, outcome);

    const next = commit("open", { a: "3", b: "4" });
    server((s) => Object.assign(s, { broken: [], unset: [`${next}/plugins/b`], log: [] }));
    exits(release("open", "--add=b"), 10, /b: it ran before/);
    assert.equal(running().b, folder("other", other, "b"));
    assert.ok(!server().log.includes("remove b"), "its settings are kept");
  });

test("a plugin a person starts during the release must run after it", (t) => {
  const { at, commit, release, running, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  commit("other", { b: "1" });
  const own = at("other/plugins/b");
  const second = commit("open", { a: "2", b: "2" });
  server((s) => {
    s.arrives = { [`${second}/plugins/a`]: { id: "b", source: `path:${own}` } };
    s.unset = [`${second}/plugins/b`];
  });
  exits(release("open", "--add=b"), 10, /b: it ran before/);
  assert.equal(running().b, own);
  assert.equal(server().plugins.b.status, "running");
});

test("a takeover that brought no plugin back is not finished by a retry while it is down", (t) => {
  const { commit, folder, last, release, running, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  const other = commit("other", { b: "1" });
  exits(release("other", "--add=b"), 0);
  commit("open", { a: "1", b: "2" });
  server((s) => (s.unset = ["plugins/b"]));
  exits(release("open", "--add=b"), 11, /b: not back in/);
  assert.equal(running().b, folder("other", other, "b"));
  const retry = () => release("open", "--add=b", `--retry-of=${last("open").id}`);
  exits(retry(), 11, /b: it ran before/);
  server((s) => (s.unset = []));
  exits(retry(), 0);
});

test("an install that did not register fails", (t) => {
  const { commit, last, release, server } = setup(t);
  commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  commit("open", { a: "1", b: "1" });
  server((s) => (s.deaf = ["b"]));
  exits(release("open", "--add=b"), 10, /b: it is not listed/);
  assert.equal(last("open").cause, "install");
});

test("a plugin the owner removed, disabled or got with the app is left alone", (t) => {
  const { commit, folder, release, running, server, tool, last } = setup(t);
  commit("open", { a: "1", b: "1", c: "1", d: "1" });
  exits(release("open", "--add=a", "--add=b", "--add=d"), 0);
  server((s) => {
    delete s.plugins.a;
    s.plugins.b.enabled = false;
    s.plugins.b.status = "disabled";
    s.plugins.c = { source: "builtin:c" };
  });
  exits(release("open", "--add=c"), 64, /built into the app/);
  const second = commit("open", { a: "2", b: "2", c: "2", d: "2" });
  exits(release("open"), 0);
  assert.deepEqual(running(), {
    b: folder("open", second, "b"),
    c: "in:c",
    d: folder("open", second, "d"),
  });

  // Removed after a first run that only waited: nothing was cut, so it stays removed.
  tool("heavy", "#!/bin/sh\nexit 75\n");
  commit("open", { a: "3", b: "3", c: "3", d: "3" });
  exits(release("open"), 75);
  assert.deepEqual([last("open").outcome, last("open").cause], ["not_run", "resources"]);
  server((s) => delete s.plugins.d);
  tool("heavy", "#!/bin/sh\nexit 0\n");
  exits(release("open"), 0);
  assert.equal(running().d, undefined);
});

test("two repositories release side by side, and a plugin moves between them only with --add", (t) => {
  const { commit, folder, record, release, running, server, last } = setup(t);
  const open = commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const other = commit("other", { b: "2" });
  exits(release("other"), 64, /no plugin of this release/);
  exits(release("other", "--add=b"), 0);
  assert.equal(running().b, folder("other", other, "b"));
  commit("open", { a: "1", b: "3" });
  exits(release("open"), 0, /outside this release/);
  assert.deepEqual(running(), { a: folder("open", open, "a"), b: folder("other", other, "b") });
  assert.deepEqual(Object.keys(record("open").verified.plugins), ["a"]);

  // A takeover that fails gives the plugin back to its release.
  const third = commit("open", { a: "1", b: "4" });
  server((s) => (s.broken = [`${third}/plugins/b`]));
  exits(release("open", "--add=b"), 10);
  assert.equal(running().b, folder("other", other, "b"));
  server((s) => (s.broken = []));
  exits(release("open", "--add=b", `--retry-of=${last("open").id}`), 0);
  assert.equal(running().b, folder("open", third, "b"));
  exits(release("other", "--add=b"), 0);
  commit("open", { a: "1" });
  exits(release("open"), 0);
  assert.equal(running().b, folder("other", other, "b"));
});

test("a plugin installed from git is not replaced", (t) => {
  const { commit, last, release, server } = setup(t);
  commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a"), 0);
  server((s) => (s.plugins.b = { source: "git:https://example.test/b" }));
  exits(release("open"), 2, /b installed from git or npm/);
  assert.equal(last("open").cause, "blocked");
});

test("a run killed while installing is marked, and the next one finishes its install", async (t) => {
  const { at, commit, folder, killedRelease, last, record, release, running, server } = setup(t);
  commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const second = commit("open", { a: "2", b: "2" });
  server((s) => (s.killed = "b"));
  assert.equal(await killedRelease("open"), "SIGKILL");
  assert.equal(last("open").phase, "installing");
  assert.equal(record("open").plugins.b.cut, true);
  const left = last("open").id;

  exits(release("open"), 2, new RegExp(`${left} of it ended interrupted`));
  assert.equal(record("open").attempts.at(-2).outcome, "interrupted");
  exits(release("open", `--retry-of=${left}`), 0);
  assert.deepEqual(running(), { a: folder("open", second, "a"), b: folder("open", second, "b") });
  assert.equal(server().jobs.length, 0);
  assert.ok(existsSync(at("release.lock")));
});

test("a run killed while preparing changed nothing, and the next one works in a folder of its own", async (t) => {
  const { at, commit, folder, killedRelease, last, record, release, running, tool } = setup(t);
  const first = commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  const second = commit("open", { a: "2" });
  const log = (end) => tool("heavy", `#!/bin/sh\npwd >> '${at("folders.log")}'\n${end}\n`);
  log("kill -9 0");
  assert.equal(await killedRelease("open"), "SIGKILL");
  assert.equal(last("open").phase, "preparing");
  assert.equal(running().a, folder("open", first, "a"));

  log("exit 0");
  exits(release("open"), 0);
  const { outcome, cause } = record("open").attempts.at(-2);
  assert.deepEqual([outcome, cause], ["not_run", "interrupted"]);
  assert.equal(running().a, folder("open", second, "a"));
  const folders = readFileSync(at("folders.log"), "utf8").trim().split("\n");
  assert.equal(new Set(folders).size, 2, folders.join("\n"));
  assert.ok(folders.every((name) => !existsSync(name)));
});

test("after a cut install the plugin belongs to the release that takes it, in both directions", async (t) => {
  const { commit, folder, killedRelease, last, release, running, server } = setup(t);
  commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const open = commit("open", { a: "1", b: "2" });
  const other = commit("other", { b: "3" });

  server((s) => (s.killed = "b"));
  assert.equal(await killedRelease("open"), "SIGKILL");
  exits(release("other", "--add=b"), 0);
  exits(release("open", `--retry-of=${last("open").id}`), 0, /outside this release/);
  assert.equal(running().b, folder("other", other, "b"));

  exits(release("open", "--add=b"), 0);
  server((s) => (s.killed = "b"));
  assert.equal(await killedRelease("other", "--add=b"), "SIGKILL");
  exits(release("open", "--add=b"), 0);
  assert.equal(last("other").phase, "installing");
  exits(release("other", `--retry-of=${last("other").id}`), 64, /no plugin of this release/);
  assert.deepEqual([last("other").phase, last("other").outcome], ["ended", "interrupted"]);
  assert.equal(running().b, folder("open", open, "b"));
});

test("one unread plugin list does not end the return", (t) => {
  const { commit, last, release, running, server } = setup(t);
  commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const before = running();
  const second = commit("open", { a: "2", b: "2" });
  server((s) => Object.assign(s, { broken: [`${second}/plugins/b`], unread: 1 }));
  exits(release("open"), 10);
  assert.deepEqual(running(), before);
  assert.equal(last("open").outcome, "failed");
  assert.equal(server().unread, undefined);
});

test("the release folder holds each submodule at its recorded commit", (t) => {
  const { at, commit, folder, git, release } = setup(t);
  const parts = [
    commit("part", {}, { files: { x: "1" } }),
    commit("part", {}, { files: { x: "2" } }),
  ];
  const pin = (sha) => ({
    before: () => {
      if (!existsSync(at("other/shared")))
        git("other", "submodule", "--quiet", "add", at("part"), "shared");
      git("other/shared", "checkout", "--quiet", sha);
    },
  });
  for (const [index, sha] of parts.entries()) {
    const other = commit("other", { b: "1" }, pin(sha));
    exits(release("other", "--add=b"), 0);
    const tree = path.join(folder("other", other, "b"), "../..");
    assert.equal(readFileSync(path.join(tree, "shared/x"), "utf8"), String(index + 1));
  }
});
