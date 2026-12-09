import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ReleaseCommandState,
  type ReleaseDeployStartInput,
  hostContract,
  installRecordSchema,
  releaseInstalledOutput,
} from "../host-contract.js";
import { releaseCommandStatus, releaseStartCommand } from "./host-command.js";
import { git as realGit, releaseCleanup } from "./host-git.js";
import {
  type RunGit,
  releaseChain,
  releaseContains,
  releaseDeployStart,
  releaseInstalled,
  releaseRange,
} from "./host-landing.js";
import type { Attempt, InstallRecord, LivePlugin } from "./install-record.mjs";
import { recordPath } from "./install-record.mjs";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const signal = new AbortController().signal;
const MISSING = "f".repeat(40);
let temp: string;
let remote: string;
let work: string;
let repo: string;
let dataDir: string;
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function identity(cwd: string): void {
  git(cwd, "config", "user.name", "Example");
  git(cwd, "config", "user.email", "example@example.com");
  git(cwd, "config", "commit.gpgsign", "false");
}

async function commit(name: string): Promise<string> {
  await writeFile(join(work, `${name}.txt`), `${name}\n`);
  git(work, "add", `${name}.txt`);
  git(work, "commit", "-qm", name);
  return git(work, "rev-parse", "HEAD");
}

function push(branch = "main"): void {
  git(work, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
}

function fetchRepo(): void {
  git(repo, "fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*");
}

interface Counted {
  run: RunGit;
  calls: string[][];
}

function counting(change?: (args: string[], result: Awaited<ReturnType<RunGit>>) => void): Counted {
  const calls: string[][] = [];
  return {
    calls,
    run: async (cwd, args, abort, timeout) => {
      calls.push(args);
      const result = await realGit(cwd, args, abort, timeout);
      change?.(args, result);
      return result;
    },
  };
}

const verbs = (calls: string[][]) => calls.map((args) => args.slice(0, 2).join(" "));

beforeEach(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "superagent-landing-")));
  remote = join(temp, "remote.git");
  work = join(temp, "work");
  repo = join(temp, "repo");
  dataDir = join(temp, "data");
  root = join(temp, "share", "1ma", "releases");
  git(temp, "init", "-q", "--bare", "-b", "main", remote);
  git(temp, "clone", "-q", remote, work);
  identity(work);
  git(work, "checkout", "-q", "-b", "main");
  await mkdir(join(work, "scripts"));
  await writeFile(
    join(work, "scripts", "deploy.mjs"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync("../argv.json", JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));\n`,
  );
  git(work, "add", "scripts");
  git(work, "commit", "-qm", "base");
  push();
  git(temp, "clone", "-q", remote, repo);
  identity(repo);
});

afterEach(() => rm(temp, { recursive: true, force: true }));

const chainInput = (main: string, installed: string[]) => ({
  repoPath: repo,
  remote: "origin",
  main,
  installed,
});

describe("releaseChain", () => {
  it("60 walk skips commits without B", async () => {
    const a = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "-b", "side");
    const b = await commit("b");
    git(work, "checkout", "-q", "main");
    const p = await commit("p");
    git(work, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    const x = git(work, "rev-parse", "HEAD");
    const y = await commit("y");
    push();
    fetchRepo();
    const counted = counting();
    const result = await releaseChain(chainInput(y, [b]), signal, counted.run);
    expect(result).toEqual({ status: "ok", base: b, chain: [y, x] });
    expect(result.status === "ok" && result.chain).not.toContain(p);
    expect(result.status === "ok" && result.chain).not.toContain(a);
    expect(verbs(counted.calls)).toEqual(["rev-list --first-parent"]);
  });

  it("25 merge commit not yet fetched", async () => {
    const b = git(work, "rev-parse", "HEAD");
    const c = await commit("c");
    const m = await commit("m");
    push();
    const first = counting();
    expect(await releaseChain(chainInput(m, [b]), signal, first.run)).toEqual({
      status: "ok",
      base: b,
      chain: [m, c],
    });
    expect(verbs(first.calls)).toEqual([
      "rev-list --first-parent",
      "cat-file -e",
      "fetch --quiet",
      "merge-base --is-ancestor",
      "rev-list --first-parent",
    ]);
  });

  it("39 waiting pass does not fetch twice", async () => {
    const b = git(work, "rev-parse", "HEAD");
    const m = await commit("m");
    push();
    await releaseChain(chainInput(m, [b]), signal);
    const again = counting();
    expect(await releaseChain(chainInput(m, [b]), signal, again.run)).toEqual({
      status: "ok",
      base: b,
      chain: [m],
    });
    expect(verbs(again.calls)).toEqual(["rev-list --first-parent"]);
  });

  it("25 a fetched main without M is an unknown fact", async () => {
    const b = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "-b", "elsewhere");
    const stray = await commit("stray");
    push("elsewhere");
    const result = await releaseChain(chainInput(stray, [b]), signal);
    expect(result).toEqual({
      status: "unknown",
      message: `the fetched main does not contain ${stray}`,
    });
  });

  it("15 server off main: M does not contain B", async () => {
    git(work, "checkout", "-q", "-b", "side");
    const b = await commit("b");
    push("side");
    git(work, "checkout", "-q", "main");
    const m = await commit("m");
    push();
    fetchRepo();
    const counted = counting();
    expect(await releaseChain(chainInput(m, [b]), signal, counted.run)).toEqual({
      status: "off_main",
      base: b,
    });
    expect(counted.calls).toHaveLength(1);
  });

  it("an installed commit missing from the checkout is not on main", async () => {
    const m = await commit("m");
    push();
    fetchRepo();
    expect(await releaseChain(chainInput(m, [MISSING]), signal)).toEqual({
      status: "off_main",
      base: MISSING,
    });
    const b = git(work, "rev-parse", "HEAD~1");
    expect(await releaseChain(chainInput(m, [b, MISSING]), signal)).toEqual({
      status: "off_main",
      base: null,
    });
  });

  it("B is the installed commit that contains the others", async () => {
    const older = git(work, "rev-parse", "HEAD");
    const b = await commit("b");
    const m = await commit("m");
    push();
    fetchRepo();
    const counted = counting();
    expect(await releaseChain(chainInput(m, [older, b, older]), signal, counted.run)).toEqual({
      status: "ok",
      base: b,
      chain: [m],
    });
    expect(verbs(counted.calls)).toEqual(["merge-base --independent", "rev-list --first-parent"]);
  });

  it("installed commits that do not contain each other are off main", async () => {
    const start = git(work, "rev-parse", "HEAD");
    const one = await commit("one");
    git(work, "checkout", "-q", "-b", "side", start);
    const two = await commit("two");
    push("side");
    git(work, "checkout", "-q", "main");
    push();
    fetchRepo();
    expect(await releaseChain(chainInput(one, [one, two]), signal)).toEqual({
      status: "off_main",
      base: null,
    });
  });

  it("the server at M has an empty chain", async () => {
    const m = git(work, "rev-parse", "HEAD");
    expect(await releaseChain(chainInput(m, [m]), signal)).toEqual({
      status: "ok",
      base: m,
      chain: [],
    });
  });

  it("26 only the newest ten are read", async () => {
    const b = git(work, "rev-parse", "HEAD");
    const made: string[] = [];
    for (let index = 0; index < 12; index++) made.push(await commit(`c${index}`));
    push();
    fetchRepo();
    expect(await releaseChain(chainInput(made.at(-1)!, [b]), signal)).toEqual({
      status: "ok",
      base: b,
      chain: made.slice(2).reverse(),
    });
  });
});

describe("releaseContains", () => {
  it("a commit whose object is missing does not contain and is not contained", async () => {
    const older = git(work, "rev-parse", "HEAD");
    const newer = await commit("newer");
    push();
    fetchRepo();
    const counted = counting();
    const result = await releaseContains(
      {
        repoPath: repo,
        pairs: [
          { descendant: newer, ancestor: older },
          { descendant: older, ancestor: newer },
          { descendant: newer, ancestor: MISSING },
          { descendant: MISSING, ancestor: older },
        ],
      },
      signal,
      counted.run,
    );
    expect(result).toEqual({ contains: [true, false, false, false] });
    expect(verbs(counted.calls).filter((verb) => verb === "merge-base --is-ancestor")).toHaveLength(
      4,
    );
  });

  it("a git failure that is not a missing object is an error", async () => {
    const head = git(work, "rev-parse", "HEAD");
    await expect(
      releaseContains(
        { repoPath: join(temp, "nowhere"), pairs: [{ descendant: head, ancestor: head }] },
        signal,
      ),
    ).rejects.toThrow();
  });
});

describe("releaseRange", () => {
  it("77 empty range attributes its own commit", async () => {
    const g = git(work, "rev-parse", "HEAD");
    const counted = counting();
    expect(await releaseRange({ repoPath: repo, from: g, commit: g }, signal, counted.run)).toEqual(
      { commits: [g] },
    );
    expect(counted.calls).toHaveLength(1);
  });

  it("lists the first-parent commits above the start that contain it", async () => {
    const from = git(work, "rev-parse", "HEAD");
    git(work, "checkout", "-q", "-b", "side");
    await commit("side");
    git(work, "checkout", "-q", "main");
    const p = await commit("p");
    git(work, "merge", "-q", "--no-ff", "-m", "merge side", "side");
    const x = git(work, "rev-parse", "HEAD");
    push();
    fetchRepo();
    expect(await releaseRange({ repoPath: repo, from, commit: x }, signal)).toEqual({
      commits: [x, p],
    });
  });

  it("an attempt without a start, or with a start the checkout lacks, is its own commit", async () => {
    const g = git(work, "rev-parse", "HEAD");
    const counted = counting();
    expect(
      await releaseRange({ repoPath: repo, from: null, commit: g }, signal, counted.run),
    ).toEqual({ commits: [g] });
    expect(counted.calls).toHaveLength(0);
    expect(await releaseRange({ repoPath: repo, from: MISSING, commit: g }, signal)).toEqual({
      commits: [g],
    });
  });

  it("an attempt commit the checkout lacks is an error, not an empty range", async () => {
    const g = git(work, "rev-parse", "HEAD");
    await expect(
      releaseRange({ repoPath: repo, from: g, commit: MISSING }, signal),
    ).rejects.toThrow(/not in the checkout/);
  });
});

describe("releaseInstalled", () => {
  const C = "c".repeat(40);
  const env = () => ({ HOME: join(temp, "home"), XDG_DATA_HOME: join(temp, "share") });
  const path = () => recordPath(env())!;
  const attempt: Attempt = {
    id: "a1",
    commit: C,
    from: null,
    startedAt: "2026-12-08T10:00:00.000Z",
    endedAt: "2026-12-08T10:05:00.000Z",
    phase: "ended",
    outcome: "failed",
    cause: "check",
    plugins: ["one"],
    reason: "check failed",
    restoredTo: C,
  };
  const record: InstallRecord = {
    plugins: { one: { commit: C, rootDir: "/releases/c/plugins/one" } },
    baseline: C,
    verified: {
      commit: C,
      plugins: { one: "/releases/c/plugins/one" },
      repository: ["one"],
      at: "2026-12-08T10:00:00.000Z",
      attempt: "a0",
    },
    attempts: [attempt],
  };
  const listJson = JSON.stringify({
    plugins: [
      {
        id: "one",
        rootDir: "/releases/c/plugins/one",
        source: "path:/x",
        status: "running",
        enabled: true,
      },
    ],
  });
  const live: LivePlugin[] = [
    {
      id: "one",
      rootDir: "/releases/c/plugins/one",
      source: "path",
      state: "running",
      reloadFailed: false,
    },
  ];

  async function write(value: unknown): Promise<void> {
    await mkdir(root, { recursive: true });
    await writeFile(path(), typeof value === "string" ? value : JSON.stringify(value));
  }

  function lister(answer: string | null) {
    const calls: number[] = [];
    return {
      calls,
      listPlugins: async () => {
        calls.push(1);
        return answer;
      },
    };
  }

  it("reads the record with no process and returns what parseRecord returns", async () => {
    await write({ ...record, addedLater: true });
    const list = lister(listJson);
    const result = await releaseInstalled({ installRecord: path(), plugins: false }, signal, {
      env: env(),
      listPlugins: list.listPlugins,
    });
    expect(result).toEqual({ record });
    expect(releaseInstalledOutput.parse(result)).toEqual(result);
    expect(list.calls).toHaveLength(0);
  });

  it("reads the plugin list once, only when asked", async () => {
    await write(record);
    const list = lister(listJson);
    const result = await releaseInstalled({ installRecord: path(), plugins: true }, signal, {
      env: env(),
      listPlugins: list.listPlugins,
    });
    expect(result).toEqual({ record, plugins: live });
    expect(list.calls).toHaveLength(1);
  });

  it.each([
    ["a list that could not be read", null],
    ["a list that is not the CLI's JSON", "{"],
    ["a list without plugins", "{}"],
  ])("%s is an unknown fact, never an empty server", async (_name, answer) => {
    await write(record);
    const result = await releaseInstalled({ installRecord: path(), plugins: true }, signal, {
      env: env(),
      listPlugins: lister(answer).listPlugins,
    });
    expect(result).toEqual({ record, plugins: null });
  });

  it("78 a missing record, or attempts null, is an unknown record", async () => {
    const options = { env: env(), listPlugins: lister(listJson).listPlugins };
    expect(
      await releaseInstalled({ installRecord: path(), plugins: false }, signal, options),
    ).toEqual({ record: null });
    await write({ ...record, attempts: null });
    expect(
      await releaseInstalled({ installRecord: path(), plugins: false }, signal, options),
    ).toEqual({ record: null });
  });

  it("refuses a path other than the release script's record", async () => {
    await write(record);
    await writeFile(join(temp, "other.json"), JSON.stringify(record));
    await expect(
      releaseInstalled({ installRecord: join(temp, "other.json"), plugins: false }, signal, {
        env: env(),
      }),
    ).rejects.toThrow(/not the release script's record/);
  });

  it("the contract carries every outcome and phase parseRecord returns", () => {
    const phases: Attempt[] = [
      {
        ...attempt,
        id: "p",
        phase: "preparing",
        outcome: null,
        cause: null,
        endedAt: null,
        restoredTo: null,
      },
      {
        ...attempt,
        id: "i",
        phase: "installing",
        outcome: null,
        cause: null,
        endedAt: null,
        restoredTo: null,
      },
      { ...attempt, id: "d", outcome: "done", cause: null, restoredTo: null },
      { ...attempt, id: "n", outcome: "not_run", cause: "future_cause", restoredTo: null },
      { ...attempt, id: "r", outcome: "not_restored", cause: null, restoredTo: null },
      { ...attempt, id: "x", outcome: "interrupted", cause: null, restoredTo: null, reason: "" },
    ];
    const full = { ...record, attempts: phases };
    expect(installRecordSchema.parse(full)).toEqual(full);
  });
});

describe("releaseDeployStart", () => {
  let g: string;
  const input = (overrides: Partial<ReleaseDeployStartInput> = {}): ReleaseDeployStartInput => ({
    targetId: "app",
    attemptId: "a3",
    repoPath: repo,
    commit: g,
    deadline: Date.now() + 60_000,
    deployScript: "scripts/deploy.mjs",
    installRecord: "/data/1ma/releases/record.json",
    workflow: "ci.yml",
    buildJobs: ["check", "workflows"],
    ...overrides,
  });
  const attemptPath = (id: string) => join(dataDir, "release", "app", id);

  async function waitFinished(
    id: string,
  ): Promise<Extract<ReleaseCommandState, { status: "finished" }>> {
    const deadline = Date.now() + 15_000;
    for (;;) {
      const state = await releaseCommandStatus(dataDir, {
        targetId: "app",
        attemptId: id,
        step: "deploy",
      });
      if (state.status === "finished") return state;
      if (Date.now() > deadline) throw new Error(`still ${state.status}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async function leftover(id: string): Promise<string> {
    const tree = join(attemptPath(id), "tree");
    await mkdir(attemptPath(id), { recursive: true });
    git(repo, "worktree", "add", "-q", "--detach", tree, g);
    return tree;
  }

  beforeEach(async () => {
    g = await commit("g");
    push();
    fetchRepo();
  });

  it("starts the script once from a fresh tree at G and removes earlier trees", async () => {
    const old1 = await leftover("a1");
    const old2 = await leftover("a2");
    const counted = counting();
    const result = await releaseDeployStart(
      dataDir,
      input({ retryOf: "manual-20261208T100000Z-ab12" }),
      signal,
      { git: counted.run },
    );
    expect(result.status).toBe("started");
    expect(verbs(counted.calls)).toEqual([
      "worktree remove",
      "worktree remove",
      "worktree prune",
      "worktree add",
      "rev-parse HEAD",
      "status --porcelain",
    ]);
    expect(existsSync(old1) || existsSync(old2)).toBe(false);
    expect(existsSync(attemptPath("a1"))).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(old1);
    expect((await waitFinished("a3")).exitCode).toBe(0);
    const tree = join(attemptPath("a3"), "tree");
    expect(JSON.parse(await readFile(join(attemptPath("a3"), "argv.json"), "utf8"))).toEqual({
      argv: [
        `--commit=${g}`,
        "--attempt=a3",
        "--record=/data/1ma/releases/record.json",
        "--workflow=ci.yml",
        "--build-job=check",
        "--build-job=workflows",
        "--retry-of=manual-20261208T100000Z-ab12",
      ],
      cwd: tree,
    });
    expect(git(tree, "rev-parse", "HEAD")).toBe(g);

    const again = counting();
    const second = await releaseDeployStart(dataDir, input(), signal, { git: again.run });
    expect(second).toMatchObject({ status: "started", command: { status: "finished" } });
    expect(again.calls).toHaveLength(0);

    await releaseCleanup(dataDir, { targetId: "app", attemptId: "a3", repoPath: repo }, signal);
    expect(existsSync(tree)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(tree);
  });

  it("20 refuses after the deadline before it touches anything", async () => {
    const old = await leftover("a1");
    const counted = counting();
    const started: unknown[] = [];
    const result = await releaseDeployStart(dataDir, input({ deadline: Date.now() - 1 }), signal, {
      git: counted.run,
      startCommand: async (...args) => {
        started.push(args);
        return releaseStartCommand(...args);
      },
    });
    expect(result).toMatchObject({ status: "refused", reason: "deadline" });
    expect(counted.calls).toHaveLength(0);
    expect(started).toHaveLength(0);
    expect(existsSync(old)).toBe(true);
  });

  it("refuses when the deadline passes while the tree is made", async () => {
    let clock = 0;
    const started: unknown[] = [];
    const result = await releaseDeployStart(dataDir, input({ deadline: 2 }), signal, {
      now: () => ++clock,
      startCommand: async (...args) => {
        started.push(args);
        return releaseStartCommand(...args);
      },
    });
    expect(result).toMatchObject({ status: "refused", reason: "deadline" });
    expect(started).toHaveLength(0);
  });

  it("refuses a tree that is not at G", async () => {
    const counted = counting((args, result) => {
      if (args[0] === "rev-parse") result.stdout = `${MISSING}\n`;
    });
    const started: unknown[] = [];
    const result = await releaseDeployStart(dataDir, input(), signal, {
      git: counted.run,
      startCommand: async (...args) => {
        started.push(args);
        return releaseStartCommand(...args);
      },
    });
    expect(result).toMatchObject({ status: "refused", reason: "tree" });
    expect(started).toHaveLength(0);
  });

  it("refuses a tree that is not clean", async () => {
    const counted = counting((args, result) => {
      if (args[0] === "status") result.stdout = "?? stray.txt\n";
    });
    const result = await releaseDeployStart(dataDir, input(), signal, { git: counted.run });
    expect(result).toMatchObject({ status: "refused", reason: "tree" });
  });

  it("refuses a deploy script that leaves the tree or is missing", async () => {
    await symlink(join(temp, "outside.mjs"), join(work, "scripts", "escape.mjs"));
    await writeFile(join(temp, "outside.mjs"), "");
    git(work, "add", "scripts/escape.mjs");
    git(work, "commit", "-qm", "escape");
    push();
    fetchRepo();
    const head = git(work, "rev-parse", "HEAD");
    expect(
      await releaseDeployStart(
        dataDir,
        input({ commit: head, deployScript: "scripts/escape.mjs" }),
        signal,
      ),
    ).toMatchObject({ status: "refused", reason: "tree" });
    expect(
      await releaseDeployStart(
        dataDir,
        input({ attemptId: "a4", commit: head, deployScript: "scripts/none.mjs" }),
        signal,
      ),
    ).toMatchObject({ status: "refused", reason: "tree" });
  });

  it("keeps the tree of an earlier attempt whose command still runs", async () => {
    const old = await leftover("a1");
    await releaseStartCommand(dataDir, {
      targetId: "app",
      attemptId: "a1",
      step: "deploy",
      cwd: old,
      argv: [process.execPath, "-e", "setTimeout(() => {}, 1500)"],
      env: {},
      timeoutMs: 60_000,
    });
    const result = await releaseDeployStart(dataDir, input(), signal);
    expect(result.status).toBe("started");
    expect(existsSync(old)).toBe(true);
    await waitFinished("a1");
    await waitFinished("a3");
  });
});

describe("host contract of the landing", () => {
  const sha = "a".repeat(40);
  const deploy = {
    targetId: "app",
    attemptId: "a1",
    repoPath: "/repo",
    commit: sha,
    deadline: 1,
    deployScript: "scripts/release-linux.mjs",
    installRecord: "/data/record.json",
    workflow: "ci.yml",
    buildJobs: ["check"],
  };

  it("never lets a retry layer repeat a merge or a deploy start", () => {
    expect("experimental_retryable" in hostContract.ghMerge).toBe(false);
    expect("experimental_retryable" in hostContract.releaseDeployStart).toBe(false);
    for (const read of [
      hostContract.gh,
      hostContract.releaseChain,
      hostContract.releaseContains,
      hostContract.releaseRange,
      hostContract.releaseInstalled,
    ])
      expect(read.experimental_retryable).toBe(true);
  });

  it("accepts a deploy start with exact identifiers only", () => {
    const schema = hostContract.releaseDeployStart.input;
    expect(schema.safeParse(deploy).success).toBe(true);
    for (const change of [
      { commit: "main" },
      { commit: sha.slice(1) },
      { attemptId: "A1" },
      { repoPath: "repo" },
      { installRecord: "record.json" },
      { deployScript: "/abs/script.mjs" },
      { deployScript: "../script.mjs" },
      { deployScript: "scripts/../../x.mjs" },
      { deployScript: "--eval=x" },
      { workflow: "../ci.yml" },
      { buildJobs: [] },
      { buildJobs: Array.from({ length: 17 }, (_, index) => `job${index}`) },
      { retryOf: "bad id" },
      { extra: true },
    ])
      expect(schema.safeParse({ ...deploy, ...change }).success).toBe(false);
  });

  it("accepts chain, range and merge inputs with 40-hex commits only", () => {
    const chain = hostContract.releaseChain.input;
    expect(
      chain.safeParse({ repoPath: "/repo", remote: "origin", main: sha, installed: [sha] }).success,
    ).toBe(true);
    expect(
      chain.safeParse({ repoPath: "/repo", remote: "origin", main: "HEAD", installed: [sha] })
        .success,
    ).toBe(false);
    expect(
      chain.safeParse({ repoPath: "/repo", remote: "-x", main: sha, installed: [sha] }).success,
    ).toBe(false);
    expect(
      hostContract.releaseRange.input.safeParse({ repoPath: "/repo", from: "HEAD~1", commit: sha })
        .success,
    ).toBe(false);
    expect(
      hostContract.ghMerge.input.safeParse({
        repo: "example/app",
        number: 7,
        head: sha,
        deadline: 1,
        bypass_rules: true,
      }).success,
    ).toBe(false);
  });
});
