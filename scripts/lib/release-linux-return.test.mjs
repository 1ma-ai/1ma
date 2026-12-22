import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { BB, exits, setup, test } from "./release-linux-harness.mjs";

test("only the plugin that changed moves; a commit that changes none moves none", (t) => {
  const { at, commit, folder, last, record, release, running, server } = setup(t);
  const first = commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const second = commit("open", { a: "1", b: "2" });
  server((s) => (s.log = []));
  exits(release("open"), 0);
  assert.deepEqual(server().log, [`install ${folder("open", second, "b")}`]);
  assert.deepEqual(running(), {
    a: folder("open", first, "a"),
    b: folder("open", second, "b"),
  });
  const heavyRuns = readFileSync(at("heavy.log"), "utf8");
  const third = commit("open", { a: "1", b: "2" }, { files: { "docs/x.md": "x" } });
  exits(release("open"), 0, /no plugin on this server changed/);
  assert.equal(server().log.length, 1);
  assert.equal(readFileSync(at("heavy.log"), "utf8"), heavyRuns);
  assert.equal(record("open").verified.commit, third);
  assert.equal(last("open").from, second);
  commit("open", { a: "1", b: "2" }, { files: { "pnpm-lock.yaml": "x" } });
  exits(release("open"), 0, /installed: a, b/);
});

test("a commit that is not on main, not green, older or already failed is refused", (t) => {
  const { ci, commit, git, last, release, running, folder, server } = setup(t);
  const first = commit("open", { a: "1" });
  exits(release("open", "--add=a"), 0);
  git("open-checkout", "commit", "--quiet", "--allow-empty", "-m", "local");
  exits(release("open", "HEAD"), 2, /not on origin\/main/);
  assert.equal(last("open").commit, first);

  const second = commit("open", { a: "2" });
  ci({ conclusion: "failure" });
  exits(release("open"), 2, /is red, not green/);
  assert.deepEqual([last("open").outcome, last("open").cause], ["not_run", "refused"]);
  ci({ http: 500 });
  exits(release("open"), 75, /github/);
  ci({});
  exits(release("open"), 0);

  exits(release("open", first), 2, /--allow-older/);
  assert.equal(last("open").cause, "superseded");
  assert.equal(running().a, folder("open", second, "a"));
  exits(release("open", first, "--allow-older"), 0);
  assert.equal(running().a, folder("open", first, "a"));

  server((s) => (s.broken = [second]));
  exits(release("open"), 10);
  const failed = last("open");
  exits(release("open"), 2, new RegExp(`--retry-of=${failed.id}`));
  assert.equal(last("open").cause, "already_failed");
  server((s) => (s.broken = []));
  exits(release("open", `--retry-of=${failed.id}`), 0);
});

test("a return that does not work is named and is not called a return", (t) => {
  const { commit, folder, last, release, running, server } = setup(t);
  const first = commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const second = commit("open", { a: "2", b: "2" });
  server((s) => (s.broken = [`${second}/plugins/b`, `${first}/plugins/a`]));
  exits(release("open"), 11, /a: not back in/);
  assert.equal(last("open").outcome, "not_restored");
  assert.equal(running().a, folder("open", second, "a"));
  server((s) => (s.broken = []));
  exits(release("open", `--retry-of=${last("open").id}`), 0);
  assert.equal(running().b, folder("open", second, "b"));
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

test("a run that was killed is marked, and the next one finishes its install", async (t) => {
  const { at, command, commit, env, folder, last, record, release, running, server, tool } =
    setup(t);
  commit("open", { a: "1", b: "1" });
  exits(release("open", "--add=a", "--add=b"), 0);
  const second = commit("open", { a: "2", b: "2" });

  // bb.mjs replaced by one that kills the release in the middle of the second install.
  tool(
    "bb.mjs",
    BB.replace(
      '(server.log ??= []).push(action + " " + name);',
      (line) =>
        `${line}\nif (name.endsWith("/b")) { delete server.plugins.b; server.jobs = [{ state: "running" }]; save(); process.kill(-Number(readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" ")[2]), "SIGKILL"); }`,
    ),
  );
  const killed = spawn(process.execPath, [command("open")], {
    env,
    detached: true,
    stdio: "ignore",
  });
  await new Promise((resolve) => killed.on("exit", resolve));
  assert.equal(last("open").phase, "installing");
  assert.equal(record("open").plugins.b.cut, true);
  const left = last("open").id;

  tool("bb.mjs", BB);
  exits(release("open"), 2, new RegExp(`${left} of it ended interrupted`));
  assert.equal(record("open").attempts.at(-2).outcome, "interrupted");
  exits(release("open", `--retry-of=${left}`), 0);
  assert.deepEqual(running(), { a: folder("open", second, "a"), b: folder("open", second, "b") });
  assert.equal(server().jobs.length, 0);
  assert.ok(existsSync(at("release.lock")));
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
