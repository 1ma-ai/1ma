import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test as base } from "node:test";
import { parseRecord, recordPath } from "./release/install-record.mjs";

// Runs scripts/release-linux.mjs itself, on repositories of its own with stand-ins
// for bb, gh and the heavy queue.
const script = new URL("../release-linux.mjs", import.meta.url).href;
export const test = (name, run) => base(name, { skip: process.platform !== "linux" }, run);
const pluginIdModule = new URL("./plugin-id.mjs", import.meta.url).href;

// bb keeps its plugins in a JSON file: { plugins: {id: {source, status, enabled}}, jobs, broken,
// stuck, unset, upsets, arrives, deaf, killed, unread, log }. `broken` are folders whose plugin does not start: a move to one is
// undone, as bb does. `unset` are folders whose plugin starts only after a person configures it. `upsets` maps such a folder to another plugin, which waits for its settings once the first is installed. `arrives` maps one to a plugin { id, source } that a person installs while the release moves the first. `killed` ends the release in the middle of installing that plugin. `unread` lists after
// such a failed move work, and the next one fails once.
const BB = `#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { pluginId } from ${JSON.stringify(pluginIdModule)};
const file = process.env.FAKE_SERVER;
const server = JSON.parse(readFileSync(file, "utf8"));
const [, action, name] = process.argv.slice(2);
const save = () => writeFileSync(file, JSON.stringify(server));
const say = (value) => console.log(JSON.stringify(value));
const broken = (folder) => (server.broken ?? []).some((part) => folder.includes(part));
const unset = (folder) => (server.unset ?? []).some((part) => folder.includes(part));
if (action === "install-jobs") {
  say({ jobs: server.jobs ?? [] });
  if (server.jobs?.length) { server.jobs.pop(); save(); }
} else if (action === "list") {
  if (server.failed && server.unread !== undefined) {
    const fails = server.unread-- === 0;
    if (fails) delete server.unread;
    save();
    if (fails) process.exit(1);
  }
  say({
    plugins: Object.entries(server.plugins).map(([id, plugin]) => ({
      id, status: "running", statusDetail: null, enabled: true,
      rootDir: plugin.source.replace(/^[a-z]+:/, ""), ...plugin,
    })),
  });
} else if (action === "install" || action === "reload") {
  (server.log ??= []).push(action + " " + name);
  const folder = action === "install" ? name : server.plugins[name].source.slice(5);
  const id = pluginId(JSON.parse(readFileSync(folder + "/package.json", "utf8")).name);
  if (server.killed === id) {
    delete server.killed;
    delete server.plugins[id];
    server.jobs = [{ state: "running" }];
    save();
    process.kill(0, "SIGKILL");
  }
  for (const [part, { id: other, source }] of Object.entries(server.arrives ?? {}))
    if (folder.includes(part)) server.plugins[other] = { source, status: "running" };
  if ((server.deaf ?? []).includes(id)) { save(); process.exit(0); }
  if (broken(folder)) {
    server.failed = true;
    if (!server.plugins[id]) server.plugins[id] = { source: "path:" + folder, status: "error" };
    save();
    console.error(id + " failed to start");
    process.exit(1);
  }
  server.plugins[id] = { source: "path:" + folder, status: unset(folder) ? "needs-configuration" : "running", enabled: server.plugins[id]?.enabled ?? true };
  for (const [part, other] of Object.entries(server.upsets ?? {}))
    if (folder.includes(part)) server.plugins[other].status = "needs-configuration";
  save();
} else if (action === "remove") {
  (server.log ??= []).push("remove " + name);
  if (!(server.stuck ?? []).includes(name)) delete server.plugins[name];
  save();
} else process.exit(2);
`;

// The newest run of the commit and its jobs, from { conclusion, jobs: {name: conclusion} }.
const GH = `#!/usr/bin/env node
import { readFileSync } from "node:fs";
const url = process.argv.at(-1);
const { conclusion = "success", jobs = {}, http = 200 } = JSON.parse(readFileSync(process.env.FAKE_CI, "utf8"));
const answer = (status, body) => {
  process.stdout.write("HTTP/2.0 " + status + " X\\r\\nA: b\\r\\n\\r\\n" + JSON.stringify(body));
  process.exit(status < 300 ? 0 : 1);
};
if (http !== 200) answer(http, { message: "no" });
const sha = new URL("https://x" + url).searchParams.get("head_sha");
if (url.includes("/jobs?")) {
  const list = Object.entries(jobs).map(([name, conclusion]) => ({ name, status: "completed", conclusion }));
  answer(200, { total_count: list.length, jobs: list });
}
const run = { id: 1, head_sha: sha, head_branch: "main", event: "push", status: "completed", conclusion };
answer(200, { total_count: 1, workflow_runs: [run] });
`;

export function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), "release-run-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  const tool = (name, text) => {
    mkdirSync(at("bin"), { recursive: true });
    writeFileSync(at("bin", name), text, { mode: 0o755 });
  };
  tool("bb.mjs", BB);
  tool("gh", GH);
  tool("heavy", `#!/bin/sh\necho run >> '${at("heavy.log")}'\nexit 0\n`);
  writeFileSync(at("server.json"), '{"plugins":{}}');
  writeFileSync(at("ci.json"), "{}");
  const {
    BB_CLI: _cli,
    ONEMA_RELEASE_SOURCE: _source,
    ONEMA_REPO: _repo,
    ...inherited
  } = process.env;
  const env = {
    ...inherited,
    PATH: `${at("bin")}:${process.env.PATH}`,
    HOME: at("home"),
    XDG_DATA_HOME: at("data"),
    GIT_CONFIG_GLOBAL: at("gitconfig"),
    BB_CLI: at("bin/bb.mjs"),
    FAKE_SERVER: at("server.json"),
    FAKE_CI: at("ci.json"),
    ONEMA_HEAVY: at("bin/heavy"),
    ONEMA_RELEASE_LOCK: at("release.lock"),
    ONEMA_RELEASE_SETTLE_MS: "20000",
  };
  mkdirSync(at("home"));
  writeFileSync(
    at("gitconfig"),
    '[user]\nname = t\nemail = t@example.test\n[protocol "file"]\nallow = always\n[init]\ndefaultBranch = main\n',
  );
  const git = (directory, ...args) =>
    execFileSync("git", ["-C", at(directory), ...args], {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

  // `plugins` maps a directory under plugins/ to the text of its server file. The commit carries
  // a script that releases the tree it is in, as another repository's own wrapper does.
  function commit(name, plugins, { files = {}, before = () => {} } = {}) {
    if (!existsSync(at(name))) {
      mkdirSync(at(name));
      git(name, "init", "--quiet");
      git(name, "commit", "--quiet", "--allow-empty", "-m", "start");
    }
    rmSync(at(name, "plugins"), { recursive: true, force: true });
    const write = (file, text) => {
      mkdirSync(path.dirname(at(name, file)), { recursive: true });
      writeFileSync(at(name, file), text);
    };
    for (const [id, text] of Object.entries(plugins)) {
      write(
        `plugins/${id}/package.json`,
        JSON.stringify({ name: `bb-plugin-${id}`, version: "1.0.0" }),
      );
      write(`plugins/${id}/server.ts`, text);
    }
    write(
      ".bb/plugins.json",
      JSON.stringify({
        plugins: Object.keys(plugins).map((id) => ({ source: `./plugins/${id}` })),
      }),
    );
    write(
      "scripts/release-linux.mjs",
      `import { fileURLToPath } from "node:url";
process.env.ONEMA_RELEASE_SOURCE = fileURLToPath(new URL("..", import.meta.url));
process.env.ONEMA_REPO = ${JSON.stringify(`x/${name}`)};
process.env.ONEMA_RELEASE_WORKTREE ??= ${JSON.stringify(at(`${name}-old`))};
await import(${JSON.stringify(script)});
`,
    );
    for (const [file, text] of Object.entries(files)) write(file, text);
    before();
    git(name, "add", "-A");
    git(name, "commit", "--quiet", "--allow-empty", "-m", "x");
    if (!existsSync(at(`${name}-checkout`)))
      execFileSync("git", ["clone", "--quiet", at(name), at(`${name}-checkout`)], { env });
    return git(name, "rev-parse", "HEAD");
  }
  const command = (name) => at(`${name}-checkout`, "scripts/release-linux.mjs");
  const release = (name, ...args) =>
    spawnSync(process.execPath, [command(name), ...args], { encoding: "utf8", env });
  // No file the run writes may grow beyond this many KiB: a disk that fills up in the middle of a write.
  const releaseWithFullDisk = (kib, name, ...args) =>
    spawnSync(
      "bash",
      ["-c", 'ulimit -f "$0" && exec "$@"', String(kib), process.execPath, command(name), ...args],
      { encoding: "utf8", env },
    );
  // In a process group of its own, so that a stand-in can kill the whole run.
  const killedRelease = (name, ...args) =>
    new Promise((resolve) =>
      spawn(process.execPath, [command(name), ...args], {
        env,
        detached: true,
        stdio: "ignore",
      }).on("exit", (_code, signal) => resolve(signal)),
    );
  const server = (change) => {
    const value = JSON.parse(readFileSync(at("server.json"), "utf8"));
    if (change === undefined) return value;
    change(value);
    writeFileSync(at("server.json"), JSON.stringify(value));
  };
  const ci = (value) => writeFileSync(at("ci.json"), JSON.stringify(value));
  const file = (name) => recordPath(env, `x/${name}`);
  const record = (name) => {
    const json = readFileSync(file(name), "utf8");
    assert.notEqual(parseRecord(json), null, json);
    return JSON.parse(json);
  };
  const last = (name) => record(name).attempts.at(-1);
  const folder = (name, sha, id) => path.join(path.dirname(file(name)), sha, "plugins", id);
  const running = () =>
    Object.fromEntries(
      Object.entries(server().plugins).map(([id, plugin]) => [id, plugin.source.slice(5)]),
    );
  return {
    at,
    ci,
    command,
    commit,
    env,
    file,
    folder,
    git,
    killedRelease,
    last,
    record,
    release,
    releaseWithFullDisk,
    running,
    server,
    tool,
  };
}

export const exits = (result, code, pattern = /(?:)/) => {
  assert.equal(result.status, code, `${result.stdout}${result.stderr}`);
  assert.match(`${result.stdout}${result.stderr}`, pattern);
};
