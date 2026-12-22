import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  deployPlugins,
  deployable,
  installedSource,
  parseArgs,
  strandedPlugins,
} from "./release-linux.mjs";

const SHA = "8887e030c929493074c2eccd71e0242e209eaa70";

function fakeBb({
  sources = {},
  failInstall = new Set(),
  theme = "1ma",
  themeAfterInstall = null,
}) {
  const calls = [];
  const installed = { ...sources };
  let active = theme;
  return {
    calls,
    installed,
    bb: {
      activeTheme: () => active,
      setTheme: (id) => {
        calls.push(`theme ${id}`);
        active = id;
      },
      source: (id) => installed[id] ?? null,
      remove: (id) => {
        calls.push(`remove ${id}`);
        delete installed[id];
      },
      install: (from) => {
        calls.push(`install ${from}`);
        if (themeAfterInstall) active = themeAfterInstall;
        if (failInstall.has(from)) throw new Error(`cannot build ${from}`);
        const id = from.startsWith("/") ? from.split("/").pop() : /#([^/]+)\//.exec(from)[1];
        installed[id] = from.startsWith("/") ? `path:${from}` : from;
      },
    },
  };
}

const worktree = "/release";
const entries = [
  { id: "1ma-theme", directory: "/release/plugins/1ma-theme", version: "0.1.0" },
  { id: "1ma-brand", directory: "/release/plugins/1ma-brand", version: "0.3.0" },
];

describe("arguments", () => {
  test("a typo in a flag stops the release instead of being ignored", () => {
    assert.throws(() => parseArgs(["--replace-manged"]), /unknown option --replace-manged/);
    assert.throws(() => parseArgs(["main", "feature"]), /at most one ref/);
    assert.deepEqual(parseArgs([]), { ref: "origin/main", replaceManaged: false, add: [] });
    assert.deepEqual(parseArgs(["--replace-managed", "abc123"]), {
      ref: "abc123",
      replaceManaged: true,
      add: [],
    });
  });

  test("new plugins are named one by one with --add=<id>", () => {
    assert.deepEqual(parseArgs(["--add=1ma-theme", "--add=1ma-brand"]).add, [
      "1ma-theme",
      "1ma-brand",
    ]);
    assert.throws(() => parseArgs(["--add="]), /--add= needs a plugin id/);
    assert.throws(() => parseArgs(["--add", "1ma-theme"]), /unknown option --add/);
  });
});

describe("which commits may be deployed", () => {
  const green = { status: "completed", conclusion: "success" };
  test("only a commit on main whose latest CI run on main succeeded", () => {
    assert.equal(deployable({ sha: SHA, onMain: true, latestCiRun: green }), null);
    assert.match(
      deployable({ sha: SHA, onMain: false, latestCiRun: green }),
      /not on origin\/main/,
    );
    assert.match(deployable({ sha: SHA, onMain: true, latestCiRun: null }), /no CI run/);
    assert.match(
      deployable({
        sha: SHA,
        onMain: true,
        latestCiRun: { status: "in_progress", conclusion: null },
      }),
      /still in_progress/,
    );
    assert.match(
      deployable({
        sha: SHA,
        onMain: true,
        latestCiRun: { status: "completed", conclusion: "failure" },
      }),
      /finished with failure/,
    );
    assert.match(deployable({ sha: "", onMain: true, latestCiRun: green }), /cannot resolve/);
  });
});

describe("installed sources", () => {
  test("a missing source is unknown, not a crash", () => {
    assert.equal(installedSource(null), null);
    assert.equal(
      installedSource('{"requested":"path:/release/plugins/1ma-theme"}'),
      "path:/release/plugins/1ma-theme",
    );
    assert.equal(installedSource("{}"), "unknown");
  });
});

describe("deploying", () => {
  const onServer = {
    "1ma-theme": "path:/release/plugins/1ma-theme",
    "1ma-brand": "path:/release/plugins/1ma-brand",
  };

  test("a plugin the server does not have stays off it unless named with --add", () => {
    const lines = [];
    const fake = fakeBb({ sources: { "1ma-theme": onServer["1ma-theme"] } });
    deployPlugins({
      worktree,
      entries,
      replaceManaged: false,
      bb: fake.bb,
      log: (line) => lines.push(line),
    });
    assert.deepEqual(fake.calls, ["install /release/plugins/1ma-theme"]);
    assert.equal(fake.installed["1ma-brand"], undefined);
    assert.ok(
      lines.includes("1ma-brand: not on this server, left out; install it with --add=1ma-brand"),
    );

    const added = fakeBb({ sources: { "1ma-theme": onServer["1ma-theme"] } });
    deployPlugins({
      worktree,
      entries,
      replaceManaged: false,
      add: ["1ma-brand"],
      bb: added.bb,
      log: () => {},
    });
    assert.deepEqual(added.calls, [
      "install /release/plugins/1ma-theme",
      "install /release/plugins/1ma-brand",
    ]);
  });

  test("--add with a plugin the release does not have stops before anything changes", () => {
    const fake = fakeBb({ sources: onServer });
    assert.throws(
      () =>
        deployPlugins({
          worktree,
          entries,
          replaceManaged: false,
          add: ["1ma-home-dashboard"],
          bb: fake.bb,
          log: () => {},
        }),
      /does not have: 1ma-home-dashboard/,
    );
    assert.deepEqual(fake.calls, []);
  });

  test("a plugin built into the app is never touched, not even with --replace-managed", () => {
    const lines = [];
    const fake = fakeBb({
      sources: { "1ma-theme": "builtin:1ma-theme", "1ma-brand": onServer["1ma-brand"] },
    });
    const blocked = deployPlugins({
      worktree,
      entries,
      replaceManaged: true,
      bb: fake.bb,
      log: (line) => lines.push(line),
    });
    assert.deepEqual(blocked, []);
    assert.deepEqual(fake.calls, ["install /release/plugins/1ma-brand"]);
    assert.ok(lines.includes("1ma-theme: built into the app, comes with its updates; left alone"));
  });

  test("managed installs are left alone without --replace-managed", () => {
    const fake = fakeBb({
      sources: {
        "1ma-theme": onServer["1ma-theme"],
        "1ma-brand": "git+https://github.com/1ma-ai/1ma#1ma-brand/v0.3.0",
      },
    });
    const blocked = deployPlugins({
      worktree,
      entries,
      replaceManaged: false,
      bb: fake.bb,
      log: () => {},
    });
    assert.deepEqual(blocked, [
      "1ma-brand (installed from git+https://github.com/1ma-ai/1ma#1ma-brand/v0.3.0)",
    ]);
    assert.deepEqual(fake.calls, ["install /release/plugins/1ma-theme"]);
  });

  test("a failed replacement puts the previous install back", () => {
    const previous = "git+https://github.com/1ma-ai/1ma#1ma-brand/v0.3.0";
    const fake = fakeBb({
      sources: { "1ma-brand": previous },
      failInstall: new Set(["/release/plugins/1ma-brand"]),
    });
    assert.throws(
      () => deployPlugins({ worktree, entries, replaceManaged: true, bb: fake.bb, log: () => {} }),
      /cannot build \/release\/plugins\/1ma-brand/,
    );
    assert.deepEqual(fake.calls.slice(-3), [
      "remove 1ma-brand",
      "install /release/plugins/1ma-brand",
      `install ${previous}`,
    ]);
    assert.equal(fake.installed["1ma-brand"], previous);
  });

  test("an unknown previous source is reported instead of guessed", () => {
    const fake = fakeBb({
      sources: { "1ma-brand": "unknown" },
      failInstall: new Set(["/release/plugins/1ma-brand"]),
    });
    assert.throws(
      () => deployPlugins({ worktree, entries, replaceManaged: true, bb: fake.bb, log: () => {} }),
      /previous source is unknown, so the plugin is not installed now/,
    );
  });

  test("the theme comes back even when an install fails", () => {
    const fake = fakeBb({
      sources: onServer,
      theme: "1ma",
      themeAfterInstall: "bb-default",
      failInstall: new Set(["/release/plugins/1ma-brand"]),
    });
    assert.throws(() =>
      deployPlugins({ worktree, entries, replaceManaged: false, bb: fake.bb, log: () => {} }),
    );
    assert.equal(fake.bb.activeTheme(), "1ma");
    assert.equal(fake.calls.at(-1), "theme 1ma");
  });
});

describe("two releases on one server", () => {
  const moved = { id: "1ma-closed", version: "0.2.0" };
  const older = [...entries, { ...moved, directory: "/release/plugins/1ma-closed" }];
  const other = [{ ...moved, directory: "/release-other/plugins/1ma-closed" }];
  const start = {
    "1ma-theme": "path:/release/plugins/1ma-theme",
    "1ma-closed": "path:/release/plugins/1ma-closed",
  };
  const listed = (installed) => Object.entries(installed).map(([id, source]) => ({ id, source }));
  const holds = (release) => (directory) =>
    release.some((entry) => entry.directory === `/release/${directory}`);

  test("a plugin moved to another release is not taken back by an older commit of this one", () => {
    const lines = [];
    const log = (line) => lines.push(line);
    const { bb, installed } = fakeBb({ sources: start });
    deployPlugins({
      worktree: "/release-other",
      entries: other,
      replaceManaged: false,
      add: ["1ma-closed"],
      bb,
      log,
    });
    assert.equal(installed["1ma-closed"], "path:/release-other/plugins/1ma-closed");
    deployPlugins({ worktree, entries: older, replaceManaged: true, bb, log });
    assert.equal(installed["1ma-closed"], "path:/release-other/plugins/1ma-closed");
    assert.ok(
      lines.includes(
        "1ma-closed: installed from /release-other/plugins/1ma-closed, outside this release; left alone, take it over with --add=1ma-closed",
      ),
    );
    assert.deepEqual(
      strandedPlugins({ installed: listed(installed), worktree, holds: holds(entries) }),
      [],
    );
  });

  test("a directory that only starts like this release's belongs to another one", () => {
    const { bb, calls } = fakeBb({
      sources: { "1ma-theme": "path:/release-other/plugins/1ma-theme" },
    });
    deployPlugins({ worktree, entries, replaceManaged: false, bb, log: () => {} });
    assert.deepEqual(calls, []);
  });

  test("a commit without a plugin that still runs from this release is refused", () => {
    assert.deepEqual(
      strandedPlugins({ installed: listed(start), worktree, holds: holds(entries) }),
      ["1ma-closed"],
    );
    assert.deepEqual(
      strandedPlugins({ installed: listed(start), worktree, holds: holds(older) }),
      [],
    );
  });

  test("plugins from the app, git and npm do not depend on this release", () => {
    const installed = [
      { id: "1ma-bots", source: "builtin:1ma-bots" },
      { id: "one", source: "git:https://example.test/one" },
      { id: "two", source: "npm:two@1.0.0" },
    ];
    assert.deepEqual(strandedPlugins({ installed, worktree, holds: () => false }), []);
  });

  test("a plugin without a source stops the release instead of being guessed", () => {
    assert.throws(
      () => strandedPlugins({ installed: [{ id: "1ma-closed" }], worktree, holds: () => true }),
      /does not say where 1ma-closed is installed from/,
    );
  });
});
