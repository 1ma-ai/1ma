import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as base } from "node:test";
import { fileURLToPath } from "node:url";

// scripts/release-linux.mjs itself, on a repository of its own with stand-ins
// for bb, gh and the heavy queue.
const script = fileURLToPath(new URL("../release-linux.mjs", import.meta.url));
const test = (name, run) => base(name, { skip: process.platform !== "linux" }, run);
const pluginIdModule = new URL("./plugin-id.mjs", import.meta.url).href;

const BB = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { pluginId } from ${JSON.stringify(pluginIdModule)};
const file = process.env.FAKE_SERVER;
const installed = JSON.parse(readFileSync(file, "utf8"));
const [group, action, name] = process.argv.slice(2);
const say = (value) => console.log(JSON.stringify(value));
if (group === "theme") say({ active: null });
else if (action === "list")
  say({ plugins: Object.entries(installed).map(([id, source]) => ({ id, source })) });
else if (action === "source") {
  if (!(name in installed)) process.exit(1);
  say({ requested: installed[name] });
} else if (action === "install") {
  installed[pluginId(JSON.parse(readFileSync(name + "/package.json", "utf8")).name)] = "path:" + name;
  writeFileSync(file, JSON.stringify(installed));
} else process.exit(2);
`;

function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), "release-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const tool = (name, text) => {
    mkdirSync(at("bin"), { recursive: true });
    writeFileSync(at("bin", name), text, { mode: 0o755 });
  };
  tool("bb.mjs", BB);
  tool("gh", `#!/bin/sh\necho '[{"status":"completed","conclusion":"success"}]'\n`);
  tool("heavy", "#!/bin/sh\nexit 0\n");
  writeFileSync(at("server.json"), "{}");
  const env = {
    ...process.env,
    PATH: `${at("bin")}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: at("gitconfig"),
    BB_CLI: at("bin/bb.mjs"),
    FAKE_SERVER: at("server.json"),
    ONEMA_HEAVY: at("bin/heavy"),
    ONEMA_RELEASE_LOCK: at("release.lock"),
  };
  writeFileSync(
    at("gitconfig"),
    '[user]\nname = t\nemail = t@example.test\n[protocol "file"]\nallow = always\n[init]\ndefaultBranch = main\n',
  );
  const git = (directory, ...args) =>
    execFileSync("git", ["-C", at(directory), ...args], { encoding: "utf8", env }).trim();

  // `plugins` maps a directory under plugins/ to the package name in it.
  function commit(name, plugins, before = () => {}) {
    if (!existsSync(at(name))) {
      mkdirSync(at(name));
      git(name, "init", "--quiet");
    }
    rmSync(at(name, "plugins"), { recursive: true, force: true });
    mkdirSync(at(name, ".bb"), { recursive: true });
    for (const [directory, packageName] of Object.entries(plugins)) {
      mkdirSync(at(name, "plugins", directory), { recursive: true });
      writeFileSync(
        at(name, "plugins", directory, "package.json"),
        JSON.stringify({ name: packageName, version: "1.0.0" }),
      );
    }
    writeFileSync(
      at(name, ".bb/plugins.json"),
      JSON.stringify({
        plugins: Object.keys(plugins).map((directory) => ({ source: `./plugins/${directory}` })),
      }),
    );
    before();
    git(name, "add", "-A");
    git(name, "commit", "--quiet", "--allow-empty", "-m", "x");
    if (!existsSync(at(`${name}-checkout`)))
      execFileSync("git", ["clone", "--quiet", at(name), at(`${name}-checkout`)], { env });
    return git(name, "rev-parse", "HEAD");
  }
  const releaseEnv = (name) => ({
    ONEMA_RELEASE_SOURCE: at(`${name}-checkout`),
    ONEMA_RELEASE_WORKTREE: at(`${name}-release`),
  });
  const release = (name, ...args) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { ...env, ...releaseEnv(name) },
    });
  const installed = () => JSON.parse(readFileSync(at("server.json"), "utf8"));
  const deployed = (name) => git(`${name}-release`, "rev-parse", "HEAD");
  return { at, commit, deployed, git, installed, release, releaseEnv, tool };
}

const passed = (result) => assert.equal(result.status, 0, result.stderr);

test("a plugin moves to another release and the first one can then drop it", (t) => {
  const { at, commit, deployed, installed, release } = setup(t);
  const first = commit("open", { a: "bb-plugin-a", b: "bb-plugin-b" });
  passed(release("open", "--add=a", "--add=b"));
  assert.equal(deployed("open"), first);

  const cleaned = commit("open", { a: "bb-plugin-a" });
  const refused = release("open");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /this server runs b from/);
  assert.equal(deployed("open"), first);

  commit("closed", { b: "bb-plugin-b" });
  passed(release("closed", "--add=b"));
  const moved = {
    a: `path:${at("open-release/plugins/a")}`,
    b: `path:${at("closed-release/plugins/b")}`,
  };
  assert.deepEqual(installed(), moved);
  passed(release("open", first));
  assert.deepEqual(installed(), moved);
  passed(release("open"));
  assert.equal(deployed("open"), cleaned);
  assert.deepEqual(installed(), moved);
});

test("a commit with another plugin in the directory of a running one is refused", (t) => {
  const { commit, deployed, release } = setup(t);
  const first = commit("open", { a: "bb-plugin-a" });
  passed(release("open", "--add=a"));
  commit("open", { a: "bb-plugin-new" });
  const refused = release("open");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /this server runs a from/);
  assert.equal(deployed("open"), first);
});

test("a release does not start while another one is between its checks and its installs", (t) => {
  const { at, commit, installed, release, releaseEnv, tool } = setup(t);
  commit("open", { b: "bb-plugin-b" });
  passed(release("open", "--add=b"));
  commit("closed", { b: "bb-plugin-b" });
  const { ONEMA_RELEASE_SOURCE, ONEMA_RELEASE_WORKTREE } = releaseEnv("closed");
  tool(
    "heavy",
    `#!/bin/sh
env -u ONEMA_RELEASE_LOCKED ONEMA_RELEASE_SOURCE='${ONEMA_RELEASE_SOURCE}' ONEMA_RELEASE_WORKTREE='${ONEMA_RELEASE_WORKTREE}' ONEMA_HEAVY=/bin/true \\
  '${process.execPath}' '${script}' --add=b 2> '${at("second.log")}'
echo $? > '${at("second.status")}'
`,
  );
  passed(release("open"));
  assert.equal(readFileSync(at("second.status"), "utf8").trim(), "75");
  assert.match(readFileSync(at("second.log"), "utf8"), /another release is running/);
  assert.deepEqual(installed(), { b: `path:${at("open-release/plugins/b")}` });

  tool("heavy", "#!/bin/sh\nexit 0\n");
  passed(release("closed", "--add=b"));
  assert.deepEqual(installed(), { b: `path:${at("closed-release/plugins/b")}` });
});

test("a submodule of the release follows the commit, also after an interrupted release", (t) => {
  const { at, commit, git, release } = setup(t);
  const parts = [commit("part", {}), commit("part", {})];
  const pin = (sha) => () => {
    if (!existsSync(at("closed/core")))
      git("closed", "submodule", "--quiet", "add", at("part"), "core");
    git("closed/core", "checkout", "--quiet", sha);
  };
  const core = () => git("closed-release/core", "rev-parse", "HEAD");
  commit("closed", { b: "bb-plugin-b" }, pin(parts[0]));
  passed(release("closed", "--add=b"));
  assert.equal(core(), parts[0]);
  commit("closed", { b: "bb-plugin-b" }, pin(parts[1]));
  passed(release("closed"));
  assert.equal(core(), parts[1]);

  git("closed-release/core", "checkout", "--quiet", parts[0]);
  passed(release("closed"));
  assert.equal(core(), parts[1]);
});
