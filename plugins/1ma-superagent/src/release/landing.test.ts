import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { landingMessages, landingStrings as text } from "../../strings.js";
import { GitHubWaiting } from "../github/gate.js";
import type { CompareStatus, PullDetail, PullRequest } from "../github/reader.js";
import type {
  GhMergeInput,
  GhMergeResult,
  ReleaseChain,
  ReleaseCommandState,
  ReleaseDeployStart,
  ReleaseDeployStartInput,
  ReleaseInstalled,
} from "../host-contract.js";
import { PrStore } from "../pr-store.js";
import { MIGRATIONS } from "../schema.js";
import type { TargetRefusal } from "../settings.js";
import type { BuildVerdict } from "./build-verdict.mjs";
import type { Actor, Target } from "./contract.js";
import {
  BLOCKED_TELL_MS,
  INCIDENT_AFTER_MS,
  type LandingGitHub,
  type LandingHost,
  RECOGNISE_AFTER_MS,
  RECORD_UNREADABLE_STOP_MS,
} from "./landing.js";
import {
  MISSING_BUILD_MS,
  RETRY_AFTER_BLOCKED_MS,
  RETRY_AFTER_NOT_RUN_MS,
} from "./landing-core.js";
import type { ReleaseAction } from "./panel-contract.js";
import { Releases } from "./releases.js";
import type { ReleaseHost } from "./run.js";
import { DEADLINE_MARGIN_MS, LEASE_MS, LandingStore, ReleaseStore } from "./store.js";

type InstallRecord = NonNullable<ReleaseInstalled["record"]>;
type Attempt = InstallRecord["attempts"][number];
type LivePlugin = NonNullable<ReleaseInstalled["plugins"]>[number];

const REPO = "o/r";
const M0 = "a".repeat(40);
const H = "e".repeat(40);
const H2 = "d".repeat(40);
const H8 = "f".repeat(40);
const T = "2026-12-09T10:00:00.000Z";
const START = 1_800_000_000_000;
const MIN = 60_000;
const DEADLINE_AFTER_START = LEASE_MS - DEADLINE_MARGIN_MS;

const TARGET: Target = {
  id: "gh",
  repo: REPO,
  repoPath: "/repo",
  reviewModels: [{ providerId: "codex", model: "m" }],
  mode: "live",
  landing: "github",
  workflow: "ci.yml",
  buildJobs: ["test"],
  installRecord: "/data/releases/record.json",
  deployScript: "scripts/release-linux.mjs",
};

const PULL: PullRequest = {
  repo: REPO,
  number: 7,
  headSha: H,
  state: "open",
  headRepo: REPO,
  headRef: "fix",
  author: "bot",
  createdAt: 1,
  updatedAt: 2,
  draft: false,
  baseRef: "main",
};

function recordAt(at: string, attempts: Attempt[] = []): InstallRecord {
  return {
    plugins: {
      one: { commit: at, rootDir: `/r/${at}/one` },
      two: { commit: at, rootDir: `/r/${at}/two` },
    },
    baseline: at,
    verified: {
      commit: at,
      plugins: { one: `/r/${at}/one`, two: `/r/${at}/two` },
      repository: ["one", "two"],
      at: T,
      attempt: "v",
    },
    attempts,
  };
}

function liveAt(at: string, broken = false): LivePlugin[] {
  return [
    {
      id: "one",
      rootDir: `/r/${at}/one`,
      source: "path",
      state: broken ? "other" : "running",
      reloadFailed: false,
    },
    { id: "two", rootDir: `/r/${at}/two`, source: "path", state: "running", reloadFailed: false },
  ];
}

function entry(
  id: string,
  commit: string,
  outcome: Attempt["outcome"],
  more: Partial<Attempt> = {},
): Attempt {
  return {
    id,
    commit,
    from: M0,
    startedAt: T,
    endedAt: outcome === null ? null : T,
    phase: outcome === null ? "installing" : "ended",
    outcome,
    cause: null,
    plugins: [],
    reason: null,
    restoredTo: null,
    ...more,
  };
}

const running: ReleaseCommandState = { status: "running", tail: "" };
const finished: ReleaseCommandState = { status: "finished", exitCode: 0, signal: null, tail: "" };
const answered = (httpStatus: number): GhMergeResult => ({
  status: "answered",
  httpStatus,
  message: "",
});

function openPull(number: number, head: string): PullDetail {
  return {
    number,
    state: "open",
    merged: false,
    draft: false,
    baseRef: "main",
    headSha: head,
    mergeableState: "clean",
    mergeCommitSha: null,
  };
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing value");
  return value;
}

interface LandingView {
  attemptId: string;
  kind: string;
  state: string;
  pr: number | null;
  head: string | null;
  mergeSha: string | null;
  parentSha: string | null;
  commit: string | null;
  retryOf: string | null;
  detail: string | null;
}

function fixture(options: { mode?: "live" | "shadow"; refusal?: TargetRefusal | null } = {}) {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const links = new PrStore(db);
  let now = START;
  let shas = 0;
  let target: Target = { ...TARGET, mode: options.mode ?? "live" };
  const calls: string[] = [];
  const starts: ReleaseDeployStartInput[] = [];
  const warn = vi.fn();

  const world = {
    history: [M0],
    builds: new Map<string, BuildVerdict>(),
    pulls: new Map<number, PullDetail>(),
    compare: new Map<string, CompareStatus>(),
    parents: new Map<string, string[]>(),
    commitPulls: new Map<string, number[]>(),
    record: recordAt(M0) as InstallRecord | null,
    plugins: liveAt(M0) as LivePlugin[] | null,
    status: { status: "absent", tail: "" } as ReleaseCommandState,
    failing: new Set<string>(),
    failure: null as Error | null,
    before: null as ((name: string, nth: number) => void) | null,
    merge: (input: GhMergeInput): GhMergeResult => land(input.number),
    queued: (): void => {},
    deployStart: (_input: ReleaseDeployStartInput): ReleaseDeployStart => {
      world.status = running;
      return { status: "started", command: running };
    },
  };
  const main = () => must(world.history.at(-1));
  const nextSha = () => (0x1000 + ++shas).toString(16).padStart(40, "0");

  function push(sha = nextSha()): string {
    world.parents.set(sha, [main()]);
    world.history.push(sha);
    return sha;
  }

  function land(
    number: number,
    change: {
      base?: string;
      head?: string;
      parents?: (parent: string, head: string) => string[];
    } = {},
  ): GhMergeResult {
    const pull = must(world.pulls.get(number));
    const head = change.head ?? pull.headSha;
    const x = nextSha();
    const parents = change.parents?.(main(), head) ?? [main(), head];
    world.pulls.set(number, {
      ...pull,
      state: "closed",
      merged: true,
      headSha: head,
      baseRef: change.base ?? pull.baseRef,
      mergeCommitSha: x,
    });
    world.parents.set(x, parents);
    if ((change.base ?? "main") === "main") world.history.push(x);
    world.commitPulls.set(x, [number]);
    return answered(200);
  }

  async function call<T>(name: string, run: () => T): Promise<T> {
    calls.push(name);
    world.before?.(name, calls.filter((entry) => entry === name).length);
    if (world.failing.has(name)) throw world.failure ?? new Error(`${name} failed`);
    return run();
  }

  function chainOf(installed: readonly string[], head: string): ReleaseChain {
    const top = world.history.indexOf(head);
    if (top < 0) return { status: "unknown", message: "main not fetched" };
    const bases = installed.map((sha) => world.history.indexOf(sha)).filter((i) => i >= 0);
    const below = bases.filter((i) => i <= top);
    if (below.length === 0) return { status: "off_main", base: null };
    const base = Math.max(...below);
    return {
      status: "ok",
      base: must(world.history[base]),
      chain: world.history
        .slice(base + 1, top + 1)
        .reverse()
        .slice(0, 10),
    };
  }

  function rangeOf(from: string | null, commit: string): string[] {
    const top = world.history.indexOf(commit);
    const bottom = from === null ? -1 : world.history.indexOf(from);
    const commits = world.history.slice(bottom + 1, top + 1).reverse();
    return commits.length === 0 ? [commit] : commits;
  }

  const github: LandingGitHub = {
    mainHead: () => call("gh:main", main),
    buildVerdict: ({ sha }) => call("gh:build", () => world.builds.get(sha) ?? "green"),
    pullDetail: (_repo, number) => call("gh:pull", () => must(world.pulls.get(number))),
    compareStatus: (_repo, _base, head) =>
      call("gh:compare", () => world.compare.get(head) ?? "ahead"),
    commitParents: (_repo, sha) => call("gh:parents", () => world.parents.get(sha) ?? []),
    mergedPullsOf: (_repo, sha) => call("gh:pulls-of", () => world.commitPulls.get(sha) ?? []),
  };
  const host: LandingHost = {
    ghMerge: (input, unsendable) =>
      call("host:merge", () => {
        world.queued();
        const why = unsendable();
        return why === null ? world.merge(input) : { status: "withdrawn" as const, reason: why };
      }),
    releaseChain: (input) => call("host:chain", () => chainOf(input.installed, input.main)),
    releaseRange: (input) =>
      call("host:range", () => ({ commits: rangeOf(input.from, input.commit) })),
    releaseInstalled: (input) =>
      call(input.plugins ? "host:plugins" : "host:record", () => ({
        record: world.record,
        plugins: input.plugins ? world.plugins : null,
      })),
    releaseDeployStart: (input) =>
      call("host:deploy", () => {
        starts.push(input);
        return world.deployStart(input);
      }),
    releaseCommandStatus: () => call("host:status", () => world.status),
    releaseCleanup: () => call("host:cleanup", () => ({})),
  };
  const pushHost = new Proxy(
    {},
    {
      get: () => () => {
        throw new Error("the push host is not used by a GitHub target");
      },
    },
  ) as ReleaseHost;

  let ids = 0;
  let admitted = true;
  const build = () =>
    new Releases(
      db,
      () => [target],
      {
        host: pushHost,
        readPull: async () => {
          throw new Error("not used");
        },
        language: async () => "en",
        spawnHelper: async () => "helper",
        findHelper: async () => null,
        warn,
        changed: () => {},
        // The incident's run stands; what it may do is the landing's to decide.
        incidents: { note: () => null, live: () => true, handles: () => false },
      },
      { retry: () => true, releases: () => true, progress: () => null },
      () => now,
      () => `id-${++ids}`,
      () => options.refusal ?? null,
      {
        io: { host, github, language: async () => "en", warn },
        signal: new AbortController().signal,
      },
    );
  let releases = build();
  const landingStore = new LandingStore(db);
  const runs = new ReleaseStore(db);

  function claim(number: number, head: string): void {
    links.record(
      { ...PULL, number, headSha: head },
      { kind: "claim", serverId: "linux", threadId: `author-${number}` },
      null,
      now,
    );
    db.prepare(
      `INSERT INTO release_reviews(attempt_id,target_id,repo,pr,head_sha,attempt,model_index,
         repo_path,state,blockers_json,owner_attention,created_at,updated_at)
       VALUES(?,'gh',?,?,?,1,0,'/repo','done','[]',NULL,1,1)`,
    ).run(`rev-${number}-${head.slice(0, 4)}`, REPO, number, head);
    world.pulls.set(number, openPull(number, head));
  }

  const landings = () =>
    db
      .prepare<[], LandingView>(
        `SELECT attempt_id AS attemptId, kind, state, pr, head, merge_sha AS mergeSha,
           parent_sha AS parentSha, commit_sha AS "commit", retry_of AS retryOf, detail
         FROM release_landings ORDER BY created_at, rowid`,
      )
      .all();

  return {
    db,
    world,
    calls,
    starts,
    warn,
    landingStore,
    runs,
    links,
    claim,
    land,
    push,
    main,
    landings,
    lastDeploy: () => must(landings().findLast((row) => row.kind === "deploy")),
    count: (name: string) => calls.filter((entry) => entry === name).length,
    clear: () => {
      calls.length = 0;
    },
    pass: async () => {
      db.prepare("UPDATE pr_links SET observed_at = ?").run(now);
      await releases.pass(now, () => admitted);
    },
    readmit: (value: boolean) => {
      admitted = value;
    },
    restart: () => {
      releases = build();
    },
    act: (action: "stop" | "continue" | "retry", actor?: Actor) =>
      releases.act({ action, targetId: "gh" }, actor),
    actAs: (action: ReleaseAction, actor: Actor) => releases.act(action, actor),
    view: () => must(releases.view(true).targets[0]),
    agentStatus: () => must(releases.agentStatus(target.repo)),
    line: () => must(releases.view(true).targets[0]).waiting,
    setTarget: (change: Partial<Target>) => {
      target = { ...target, ...change };
    },
    messages: () =>
      db
        .prepare<[], { pr: number; kind: string; text: string; thread: string }>(
          `SELECT pr, kind, text, thread_id AS thread FROM release_messages
           ORDER BY created_at, rowid`,
        )
        .all(),
    incidents: () =>
      landingStore.incidents("gh").map(({ key, kind, detail }) => ({ key, kind, detail })),
    hold: () => runs.hold("gh"),
    condition: (key: string) => landingStore.condition("gh", key),
    tick: (ms: number) => {
      now += ms;
    },
    now: () => now,
    finish: (outcome: Attempt["outcome"], more: Partial<Attempt> = {}) => {
      const deploy = must(landings().findLast((row) => row.kind === "deploy"));
      const commit = must(deploy.commit);
      const previous = must(world.record);
      const attempt = entry(deploy.attemptId, commit, outcome, {
        from: previous.verified?.commit ?? null,
        ...more,
      });
      world.status = finished;
      if (outcome === "done") {
        world.record = recordAt(commit, [...previous.attempts, attempt]);
        world.plugins = liveAt(commit);
      } else world.record = { ...previous, attempts: [...previous.attempts, attempt] };
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

async function mergeSeven(f: Fixture): Promise<string> {
  f.claim(7, H);
  await f.pass();
  return must(f.landings().at(-1)?.mergeSha);
}

async function deployHead(f: Fixture): Promise<string> {
  const x = await mergeSeven(f);
  await f.pass();
  expect(f.lastDeploy()).toMatchObject({ commit: x, state: "running" });
  return x;
}

describe("the full path", () => {
  it("merges, deploys and tells the author once the deploy is done (50: success reported before idle)", async () => {
    const f = fixture();
    f.claim(7, H);
    await f.pass();
    const x = f.main();
    expect(f.landings()).toEqual([
      expect.objectContaining({ kind: "merge", state: "merged", pr: 7, head: H, mergeSha: x }),
    ]);
    expect(f.landings()[0]?.parentSha).toBe(M0);
    expect(f.calls).toEqual([
      "host:record",
      "gh:main",
      "gh:build",
      "gh:pull",
      "host:plugins",
      "host:plugins",
      "gh:main",
      "gh:build",
      "gh:pull",
      "host:merge",
      "gh:pull",
      "gh:parents",
    ]);

    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "gh:main", "host:chain", "gh:build", "host:deploy"]);
    expect(f.starts).toEqual([
      expect.objectContaining({
        targetId: "gh",
        commit: x,
        repoPath: "/repo",
        deployScript: TARGET.deployScript,
        installRecord: TARGET.installRecord,
        workflow: "ci.yml",
        buildJobs: ["test"],
      }),
    ]);
    expect(f.starts[0]).not.toHaveProperty("retryOf");
    expect(f.line()).toBe(text.deploying(x, 0));

    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "host:status"]);

    f.finish("done");
    f.clear();
    await f.pass();
    expect(f.calls).toEqual([
      "host:record",
      "host:status",
      "host:cleanup",
      "host:range",
      "gh:main",
    ]);
    expect(f.lastDeploy().state).toBe("done");
    expect(f.messages()).toEqual([
      {
        pr: 7,
        kind: "on_server",
        thread: "author-7",
        text: landingMessages.onServer("en", 7, x, x),
      },
    ]);
    expect(f.line()).toBe(text.upToDate(x));

    await f.pass();
    expect(f.messages()).toHaveLength(1);
    expect(f.incidents()).toEqual([]);
  });
});

describe("recognising a merge (§4.1)", () => {
  it("1b: 405 ends the landing without a hold", async () => {
    const f = fixture();
    f.world.merge = () => answered(405);
    f.claim(7, H);
    await f.pass();
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "answer 405" }),
    ]);
    expect(f.hold()).toBeNull();
    expect(f.condition("pr:7")).toMatchObject({ kind: "pr", refusals: 1, backoffUntil: null });
  });

  it("a refusal of a PR closed meanwhile is not counted", async () => {
    const f = fixture();
    f.world.merge = (input) => {
      f.world.pulls.set(input.number, { ...openPull(input.number, H), state: "closed" });
      return answered(405);
    };
    f.claim(7, H);
    await f.pass();
    expect(f.landings()).toEqual([expect.objectContaining({ state: "not_merged" })]);
    expect(f.condition("pr:7")).toMatchObject({ refusals: 0 });
  });

  it("1c: 409: new head is not merged with the old verdict", async () => {
    const f = fixture();
    f.world.merge = (input) => {
      f.world.pulls.set(input.number, openPull(input.number, H2));
      return answered(409);
    };
    f.claim(7, H);
    await f.pass();
    expect(f.landings()).toEqual([expect.objectContaining({ state: "not_merged" })]);
    expect(f.condition("pr:7")).toMatchObject({ refusals: 0 });
    f.tick(11 * MIN);
    await f.pass();
    expect(f.count("host:merge")).toBe(1);
    expect(f.line()).toContain("#7 new head");
  });

  it("1d: dirty PR: author told once", async () => {
    const f = fixture();
    f.claim(7, H);
    f.world.pulls.set(7, { ...openPull(7, H), mergeableState: "dirty" });
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({ pr: 7, kind: "blocked", thread: "author-7" }),
    ]);
    f.tick(11 * MIN);
    await f.pass();
    expect(f.count("gh:pull")).toBe(2);
    expect(f.messages()).toHaveLength(1);
    expect(f.count("host:merge")).toBe(0);
  });

  it.each([
    ["PR closed between decision and merge", { state: "closed" as const }],
    ["PR back to draft", { draft: true }],
    ["1j: retargeted PR is not merged", { baseRef: "release" }],
  ])("1e: %s", async (_name, change) => {
    const f = fixture();
    f.claim(7, H);
    f.world.before = (name, nth) => {
      if (name === "gh:pull" && nth === 2) f.world.pulls.set(7, { ...openPull(7, H), ...change });
    };
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "not sent: none_mergeable" }),
    ]);
    expect(f.messages()).toEqual([]);
  });

  it("1f: a rate-limited read sends nothing until it reads again", async () => {
    const f = fixture();
    f.claim(7, H);
    f.world.failing.add("gh:pull");
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.line()).toBe(text.unreadable("#7", f.now()));
    f.world.failing.clear();
    f.tick(MIN);
    await f.pass();
    expect(f.count("host:merge")).toBe(1);
    expect(f.condition("unreadable")).toBeNull();
  });

  it("1g: lost answer: merge recognised after the deadline", async () => {
    const f = fixture();
    f.world.merge = (input) => {
      f.land(input.number);
      return { status: "no_answer", message: "timeout" };
    };
    f.claim(7, H);
    await f.pass();
    expect(f.landings()).toEqual([expect.objectContaining({ state: "sending" })]);
    f.clear();
    f.tick(DEADLINE_AFTER_START + RECOGNISE_AFTER_MS - 1);
    await f.pass();
    expect(f.calls).toEqual(["host:record"]);
    expect(f.line()).toBe(text.merging(7, H));
    f.clear();
    f.tick(1);
    await f.pass();
    expect(f.landings()[0]).toMatchObject({ state: "merged", parentSha: M0 });
    expect(f.calls).toEqual([
      "host:record",
      "gh:pull",
      "gh:parents",
      "gh:main",
      "host:chain",
      "gh:build",
      "host:deploy",
    ]);
  });

  it("1h, 8a: lost answer or crash before the request: no resend without rechecks", async () => {
    const f = fixture();
    f.world.merge = () => {
      throw new Error("process died");
    };
    f.claim(7, H);
    await f.pass();
    expect(f.landings()).toEqual([expect.objectContaining({ state: "sending" })]);
    f.world.merge = (input) => f.land(input.number);
    f.tick(DEADLINE_AFTER_START + RECOGNISE_AFTER_MS);
    f.clear();
    await f.pass();
    expect(f.landings()[0]).toMatchObject({ state: "not_merged", detail: "no answer" });
    expect(f.calls).toEqual([
      "host:record",
      "gh:pull",
      "gh:main",
      "gh:build",
      "gh:pull",
      "host:plugins",
      "host:plugins",
      "gh:main",
      "gh:build",
      "gh:pull",
      "host:merge",
      "gh:pull",
      "gh:parents",
    ]);
    expect(f.landings()[1]).toMatchObject({ state: "merged" });
  });

  it("1i, 30: three refusals back off the PR, which is tried again after the back-off", async () => {
    const f = fixture();
    f.world.merge = () => answered(403);
    f.claim(7, H);
    for (let pass = 0; pass < 3; pass++) {
      await f.pass();
      f.tick(MIN);
    }
    expect(f.count("host:merge")).toBe(3);
    expect(f.condition("pr:7")).toMatchObject({ refusals: 3 });
    expect(f.messages()).toEqual([
      expect.objectContaining({
        kind: "blocked",
        text: landingMessages.refused("en", 7, H, 403),
      }),
    ]);
    await f.pass();
    expect(f.count("host:merge")).toBe(3);
    expect(f.line()).toContain("#7 GitHub refused it, trying again later");
    f.world.merge = (input) => f.land(input.number);
    f.tick(30 * MIN);
    await f.pass();
    expect(f.count("host:merge")).toBe(4);
    expect(f.landings().at(-1)).toMatchObject({ state: "merged" });
    expect(f.messages()).toHaveLength(1);
  });

  it("1j: merge into another base stops", async () => {
    const f = fixture();
    f.world.merge = (input) => f.land(input.number, { base: "release" });
    f.claim(7, H);
    await f.pass();
    expect(f.landings()[0]).toMatchObject({ state: "stopped", detail: "merged into release" });
    expect(f.hold()).toMatchObject({ reason: "merged into release" });
    expect(f.incidents()).toEqual([
      expect.objectContaining({ kind: "hold", detail: "merged into release" }),
    ]);
    f.tick(MIN);
    await f.pass();
    expect(f.line()).toBe(
      `${text.stopped("merged into release", START)}. ${text.beforeStop(text.merging(7, H))}`,
    );
  });

  it.each([
    ["1k: merge of another head is not ours", { head: H2 }],
    ["21: squash of the same head is not ours", { parents: (parent: string) => [parent] }],
  ])("%s", async (_name, change) => {
    const f = fixture();
    f.world.merge = (input) => f.land(input.number, change);
    f.claim(7, H);
    await f.pass();
    expect(f.landings()[0]).toMatchObject({ state: "merged_elsewhere", mergeSha: null });
  });

  it("1l: outside push in the window is recorded", async () => {
    const f = fixture();
    f.world.merge = (input) => {
      f.push();
      return f.land(input.number);
    };
    f.claim(7, H);
    await f.pass();
    const outside = must(f.world.history[1]);
    expect(f.landings()[0]).toMatchObject({ state: "merged", parentSha: outside });
  });
});

describe("ready PRs the gate skips", () => {
  it("2: blocked without checks: author told after 30 min, others merge", async () => {
    const f = fixture();
    f.claim(7, H);
    f.claim(8, H8);
    f.world.pulls.set(7, { ...openPull(7, H), mergeableState: "blocked" });
    await f.pass();
    const x = f.main();
    expect(f.landings()).toEqual([expect.objectContaining({ pr: 8, state: "merged" })]);
    expect(f.messages()).toEqual([]);
    f.world.record = recordAt(x);
    f.world.plugins = liveAt(x);
    f.tick(BLOCKED_TELL_MS - 1);
    await f.pass();
    expect(f.messages()).toEqual([]);
    f.tick(10 * MIN);
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({
        pr: 7,
        kind: "blocked",
        text: landingMessages.blocked("en", 7, H, "blocked", START),
      }),
    ]);
    f.tick(11 * MIN);
    await f.pass();
    expect(f.messages()).toHaveLength(1);
  });

  it("3: unknown mergeability merges later", async () => {
    const f = fixture();
    f.claim(7, H);
    f.world.pulls.set(7, { ...openPull(7, H), mergeableState: "unknown" });
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.line()).toContain("mergeability unknown");
    f.world.pulls.set(7, openPull(7, H));
    f.tick(11 * MIN);
    await f.pass();
    expect(f.count("host:merge")).toBe(1);
  });
});

describe("the dispatch check (§4.4)", () => {
  const change = (f: Fixture, apply: () => void) => {
    f.world.before = (name, nth) => {
      if (name === "host:plugins" && nth === 2) apply();
    };
  };

  it("4: restart with changed local claim sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => f.db.prepare("UPDATE release_reviews SET blockers_json = '[1]'").run());
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "not sent: up_to_date" }),
    ]);
  });

  it("1f: a GitHub limit is named as such and raises no unreadable incident", async () => {
    const f = fixture();
    f.claim(7, H);
    const until = f.now() + 3 * 60 * MIN;
    f.world.failing.add("gh:pull");
    f.world.failure = new GitHubWaiting(until, "primary");
    await f.pass();
    f.tick(INCIDENT_AFTER_MS + MIN);
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.line()).toBe(text.githubLimit(until, "primary"));
    expect(f.condition("unreadable")).toBeNull();
    expect(f.incidents()).toEqual([]);
  });

  it("13: mode change: no new request", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => f.setTarget({ mode: "shadow" }));
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ detail: "not sent: target" });
    f.tick(MIN);
    await f.pass();
    expect(f.landings()).toHaveLength(1);
    expect(f.line()).toBe(text.shadowMerge(7, H));
  });

  it("13: mode change while the merge waits for GitHub: no request", async () => {
    const f = fixture();
    f.claim(7, H);
    let puts = 0;
    f.world.merge = (input) => {
      puts += 1;
      return f.land(input.number);
    };
    f.world.queued = () => f.setTarget({ mode: "shadow" });
    await f.pass();
    expect(puts).toBe(0);
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "not sent: target" }),
    ]);
  });

  it("13: target rebound to another repository while the merge waits: no request", async () => {
    const f = fixture();
    f.claim(7, H);
    let puts = 0;
    f.world.merge = (input) => {
      puts += 1;
      return f.land(input.number);
    };
    f.world.queued = () => f.setTarget({ repo: "acme/other" });
    await f.pass();
    expect(puts).toBe(0);
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "not sent: target" }),
    ]);
  });

  it("13: settings change while the merge waits: no request", async () => {
    const f = fixture();
    f.claim(7, H);
    let puts = 0;
    f.world.merge = (input) => {
      puts += 1;
      return f.land(input.number);
    };
    f.world.queued = () => f.readmit(false);
    await f.pass();
    expect(puts).toBe(0);
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "not sent: settings" }),
    ]);
  });

  it("19: stop while the merge waits for GitHub sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    let puts = 0;
    f.world.merge = (input) => {
      puts += 1;
      return f.land(input.number);
    };
    f.world.queued = () => void f.act("stop");
    await f.pass();
    expect(puts).toBe(0);
    expect(f.hold()).not.toBeNull();
    expect(f.landings()).toEqual([
      expect.objectContaining({ state: "not_merged", detail: "not sent: held" }),
    ]);
  });

  it("19: stop during final reads sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => void f.act("stop"));
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ state: "not_merged", detail: "not sent: held" });
  });

  it("52: retry or a new failure during final reads sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => {
      f.world.record = recordAt(M0, [
        entry("manual", H2, "failed", { cause: "install", restoredTo: M0 }),
      ]);
    });
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ detail: "not sent: up_to_date" });
  });

  it("76: plugin stopped during final reads", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => {
      f.world.plugins = liveAt(M0, true);
    });
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ detail: "not sent: deploying" });
  });

  it("main moved during final reads sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => void f.push());
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ state: "not_merged" });
  });

  it("main build turned red during final reads sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => f.world.builds.set(M0, "red"));
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ detail: "not sent: merging" });
    f.tick(MIN);
    await f.pass();
    expect(f.calls).toContain("gh:compare");
    expect(f.count("host:merge")).toBe(1);
  });

  it("8d: two passes: one merge", async () => {
    const f = fixture();
    f.claim(7, H);
    await Promise.all([f.pass(), f.pass()]);
    expect(f.count("host:merge")).toBe(1);
    expect(f.count("host:record")).toBe(1);
  });

  it("8d: stale worker after lease loss sends nothing", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => {
      f.tick(LEASE_MS);
      expect(f.landingStore.takeLease("gh", "other", f.now())).not.toBeNull();
    });
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()).toEqual([expect.objectContaining({ state: "sending" })]);
  });

  it("20: paused worker cannot send after its deadline", async () => {
    const f = fixture();
    f.claim(7, H);
    change(f, () => f.tick(DEADLINE_AFTER_START));
    await f.pass();
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()[0]).toMatchObject({ state: "not_merged", detail: "not sent: lease" });
  });

  it("20: the host refuses a merge after the deadline", async () => {
    const f = fixture();
    f.world.merge = () => ({ status: "refused", reason: "deadline" });
    f.claim(7, H);
    await f.pass();
    expect(f.landings()[0]).toMatchObject({ state: "not_merged", detail: "not sent: deadline" });
  });
});

describe("recognising a deploy (§4.1)", () => {
  it("a deploy the host refuses did not run and is tried again in 2 minutes", async () => {
    const f = fixture();
    f.world.deployStart = () => ({ status: "refused", reason: "tree", message: "dirty" });
    await f.pass();
    f.push();
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "not_run", detail: "tree: dirty" });
    expect(f.condition("deploy_not_run")).toMatchObject({
      reason: "tree: dirty",
      retryAt: f.now() + RETRY_AFTER_NOT_RUN_MS,
    });
    expect(f.count("host:cleanup")).toBe(1);
    const retryAt = f.now() + RETRY_AFTER_NOT_RUN_MS;
    await f.pass();
    expect(f.count("host:deploy")).toBe(1);
    expect(f.line()).toBe(text.deployNotRun("tree: dirty", retryAt));
  });

  it("8c: restart during deploy resumes", async () => {
    const f = fixture();
    const x = await deployHead(f);
    f.restart();
    await f.pass();
    expect(f.count("host:deploy")).toBe(1);
    f.finish("done");
    f.restart();
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "done", commit: x });
    expect(f.count("host:cleanup")).toBe(1);
  });

  it("16: failed install is a fact, not a stop", async () => {
    const f = fixture();
    const x = await deployHead(f);
    f.finish("failed", { cause: "install", reason: "check failed", restoredTo: M0 });
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "failed", detail: "check failed" });
    expect(f.hold()).toBeNull();
    expect(f.messages()).toEqual([
      expect.objectContaining({
        pr: 7,
        kind: "failed",
        text: landingMessages.failed("en", 7, x, "check failed", M0, true),
      }),
    ]);
    expect(f.count("host:deploy")).toBe(1);
    expect(f.line()).toBe(text.failed(x, "check failed"));
  });

  it("24: crash before deploy start", async () => {
    const f = fixture();
    f.world.deployStart = () => {
      throw new Error("host gone");
    };
    await deployHead(f);
    f.tick(DEADLINE_AFTER_START + RECOGNISE_AFTER_MS - 1);
    await f.pass();
    expect(f.lastDeploy().state).toBe("running");
    f.tick(1);
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "not_run", detail: "did not start" });
    expect(f.line()).toBe(text.deployNotRun("did not start", f.now() + RETRY_AFTER_NOT_RUN_MS));
    expect(f.messages()).toEqual([]);
    f.world.deployStart = (input) => {
      f.world.status = running;
      return { status: "started", command: running, ...(input && {}) };
    };
    f.tick(RETRY_AFTER_NOT_RUN_MS);
    await f.pass();
    expect(f.landings().filter((row) => row.kind === "deploy")).toHaveLength(2);
    expect(new Set(f.starts.map((start) => start.attemptId)).size).toBe(2);
  });

  it.each([
    ["installing", null, {}],
    ["interrupted", "interrupted", {}],
  ] as const)("33: lost deploy decided by its own entry (%s)", async (_name, outcome, more) => {
    const f = fixture();
    const x = await deployHead(f);
    f.finish(outcome, more);
    f.world.status = { status: "lost", tail: "" };
    await f.pass();
    const reason = text.endedWithoutResult(x);
    expect(f.lastDeploy()).toMatchObject({ state: "stopped", detail: reason });
    expect(f.hold()).toMatchObject({ reason });
    expect(f.incidents().filter((row) => row.kind === "hold")).toHaveLength(1);
  });

  it("33: lost deploy without an entry did not run", async () => {
    const f = fixture();
    await deployHead(f);
    f.world.status = { status: "lost", tail: "" };
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "not_run", detail: "lost" });
    expect(f.hold()).toBeNull();
  });

  it("preparing not ended: interrupted before any change", async () => {
    const f = fixture();
    await deployHead(f);
    f.finish(null, { phase: "preparing" });
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({
      state: "not_run",
      detail: "interrupted before any change",
    });
    expect(f.hold()).toBeNull();
  });

  it("45: lost exit over a failed restore still stops", async () => {
    const f = fixture();
    const x = await deployHead(f);
    f.finish("not_restored", { cause: "install", plugins: ["one"] });
    f.world.status = { status: "finished", exitCode: null, signal: "SIGKILL", tail: "" };
    await f.pass();
    const reason = text.notRestored(x, ["one"]);
    expect(f.lastDeploy()).toMatchObject({ state: "stopped", detail: reason });
    expect(f.hold()).toMatchObject({ reason });
    expect(f.messages()).toEqual([
      expect.objectContaining({
        pr: 7,
        kind: "not_restored",
        text: landingMessages.failed("en", 7, x, "install", M0, false),
      }),
    ]);
    expect(f.incidents().map((row) => row.kind)).toEqual(["hold", "attempt"]);
    await f.pass();
    expect(f.incidents()).toHaveLength(2);
  });

  it("a failed restore with no earlier commit still reads as a sentence", () => {
    const sha = "a".repeat(40);
    expect(landingMessages.failed("en", 7, sha, "install", null, false)).toContain(
      "could not be returned to its previous state and releases are stopped",
    );
    expect(landingMessages.failed("ru", 7, sha, "install", null, false)).toContain(
      "не удалось вернуть в прежнее состояние, выпуски остановлены",
    );
  });

  it("Continue after a stop is not undone when the stopped deploy is reported later", async () => {
    const f = fixture();
    const x = await deployHead(f);
    f.finish("not_restored", { cause: "install", plugins: ["one"] });
    f.world.failing.add("host:range");
    await f.pass();
    expect(f.hold()).not.toBeNull();
    expect(f.messages()).toEqual([]);
    await f.act("continue");
    await f.pass();
    expect(f.line()).toBe(text.stopPending(x));
    f.world.failing.clear();
    await f.pass();
    expect(f.messages()).toEqual([expect.objectContaining({ kind: "not_restored" })]);
    expect(f.hold()).toBeNull();
  });

  it("53: own attempt decides, not the commit", async () => {
    const f = fixture();
    const x = await deployHead(f);
    const id = f.lastDeploy().attemptId;
    f.world.record = recordAt(x, [entry(id, x, null), entry("manual", x, "done")]);
    f.world.status = finished;
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "stopped" });
    expect(f.hold()).not.toBeNull();
  });

  it("59: managed install blocks before any change", async () => {
    const f = fixture();
    await deployHead(f);
    f.finish("not_run", { cause: "blocked", plugins: ["one"] });
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ state: "not_run" });
    expect(f.condition("deploy_blocked")).toMatchObject({
      plugins: ["one"],
      retryAt: f.now() + RETRY_AFTER_BLOCKED_MS,
    });
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "condition", detail: "one" })]);
    expect(f.line()).toBe(text.deployBlocked(["one"], f.now() + RETRY_AFTER_BLOCKED_MS));
    expect(f.messages()).toEqual([]);
  });

  it("8f, 67: busy deploy retried with new identities; incident after 2 hours; never reported", async () => {
    const f = fixture();
    await deployHead(f);
    let tries = 1;
    while (f.now() < START + INCIDENT_AFTER_MS + 10 * MIN) {
      f.finish("not_run", { cause: "busy" });
      await f.pass();
      expect(f.incidents().length).toBe(
        f.now() - must(f.condition("deploy_not_run")).since >= INCIDENT_AFTER_MS ? 1 : 0,
      );
      f.tick(RETRY_AFTER_NOT_RUN_MS);
      await f.pass();
      tries++;
      expect(f.count("host:deploy")).toBe(tries);
    }
    expect(new Set(f.starts.map((start) => start.attemptId)).size).toBe(tries);
    expect(f.messages()).toEqual([]);
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "condition", detail: "busy" })]);
  });

  it("67: manual not_run sets no retry time", async () => {
    const f = fixture();
    await f.pass();
    f.world.record = recordAt(M0, [entry("manual", M0, "not_run", { cause: "busy" })]);
    f.push();
    await f.pass();
    expect(f.condition("deploy_not_run")).toBeNull();
    expect(f.count("host:deploy")).toBe(1);
  });

  it("record unreadable: stays running, stops after 2 hours", async () => {
    const f = fixture();
    const x = await deployHead(f);
    f.world.status = finished;
    f.world.failing.add("host:record");
    f.tick(RECORD_UNREADABLE_STOP_MS - 1);
    await f.pass();
    expect(f.lastDeploy().state).toBe("running");
    expect(f.hold()).toBeNull();
    f.tick(1);
    await f.pass();
    const reason = text.recordUnreadable(x);
    expect(f.lastDeploy()).toMatchObject({ state: "stopped", detail: reason });
    expect(f.hold()).toMatchObject({ reason });
  });
});

describe("reporting attempts", () => {
  it("37: failed outside commit: incident input", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    await f.pass();
    expect(f.lastDeploy().commit).toBe(y);
    f.finish("failed", { cause: "install", reason: "boom", restoredTo: M0 });
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "attempt" })]);
  });

  it("42: no author address: incident input", async () => {
    const f = fixture();
    await deployHead(f);
    f.db.prepare("UPDATE pr_links SET delivery_thread_id = NULL").run();
    f.finish("done");
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "no_address", detail: "#7" })]);
    f.db.prepare("UPDATE pr_links SET delivery_thread_id = 'author-7'").run();
    await f.pass();
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({ pr: 7, kind: "on_server", thread: "author-7" }),
    ]);
  });

  it("a deploy result for a pull request merged without a link goes out once it gets one", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    f.world.commitPulls.set(y, [9]);
    f.world.pulls.set(9, { ...openPull(9, H2), state: "closed", merged: true });
    await f.pass();
    f.finish("done");
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.incidents()).toEqual([]);
    f.tick(31 * 24 * 60 * MIN);
    await f.pass();
    expect(f.messages()).toEqual([]);
    f.claim(9, H2);
    await f.pass();
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({ pr: 9, kind: "on_server", thread: "author-9" }),
    ]);
    expect(f.incidents()).toEqual([]);
    expect(f.db.prepare("SELECT COUNT(*) AS n FROM release_owed").get()).toEqual({ n: 0 });
  });

  it("a deploy result owed to one repository's pull request never goes to another repository's", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    f.world.commitPulls.set(y, [9]);
    f.world.pulls.set(9, { ...openPull(9, H2), state: "closed", merged: true });
    await f.pass();
    f.finish("done");
    await f.pass();
    f.setTarget({ repo: "o/other" });
    f.links.record(
      { ...PULL, repo: "o/other", number: 9, headSha: H2 },
      { kind: "claim", serverId: "linux", threadId: "other-9" },
      null,
      f.now(),
    );
    await f.pass();
    expect(f.messages()).toEqual([]);
    f.setTarget({ repo: REPO });
    f.claim(9, H2);
    await f.pass();
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({ pr: 9, kind: "on_server", thread: "author-9" }),
    ]);
  });

  it("46: descendant verified covers our merge", async () => {
    const f = fixture();
    const x = await mergeSeven(f);
    const y = f.push();
    await f.pass();
    expect(f.lastDeploy().commit).toBe(y);
    f.finish("done");
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({ pr: 7, text: landingMessages.onServer("en", 7, x, y) }),
    ]);
  });

  it("49: failure reported while held", async () => {
    const f = fixture();
    const x = await deployHead(f);
    await f.act("stop");
    f.finish("failed", { cause: "check", reason: "red check", restoredTo: M0 });
    await f.pass();
    expect(f.hold()).toMatchObject({ reason: null });
    expect(f.messages()).toEqual([
      expect.objectContaining({ kind: "failed", text: expect.stringContaining(x.slice(0, 7)) }),
    ]);
  });

  it("63: first pass reports nothing old", async () => {
    const f = fixture();
    f.world.record = recordAt(M0, [
      entry("old-1", M0, "done"),
      entry("old-2", M0, "failed", { cause: "install" }),
    ]);
    f.world.commitPulls.set(M0, [7]);
    f.claim(7, H);
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.incidents()).toEqual([]);
  });

  it("70: bootstrap marks only ended attempts", async () => {
    const f = fixture();
    f.world.record = recordAt(M0, [entry("manual", M0, null)]);
    await f.pass();
    expect(f.hold()).toBeNull();
    f.world.record = recordAt(M0, [
      entry("manual", M0, "not_restored", { plugins: ["two"], from: M0 }),
    ]);
    await f.pass();
    expect(f.hold()).toMatchObject({ reason: text.notRestored(M0, ["two"]) });
    await f.act("continue");
    await f.pass();
    expect(f.hold()).toBeNull();
  });

  it("54, 66: a report that cannot be sent closes the gates until it is sent", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    f.world.commitPulls.set(y, [9]);
    f.claim(9, H2);
    f.world.pulls.set(9, { ...openPull(9, H2), state: "closed", merged: true });
    await f.pass();
    f.finish("done");
    f.claim(8, H8);
    f.world.failing.add("gh:pulls-of");
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.count("host:merge")).toBe(0);
    expect(f.condition("unreadable")).toMatchObject({
      fact: `the pull requests of ${y.slice(0, 7)}`,
    });
    expect(f.line()).toBe(text.upToDate(y));
    f.world.failing.clear();
    f.tick(MIN);
    await f.pass();
    expect(f.messages()).toEqual([expect.objectContaining({ pr: 9, kind: "on_server" })]);
    expect(f.count("host:merge")).toBe(1);
  });

  it("1f: a report waiting for a GitHub limit raises no unreadable incident", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    f.world.commitPulls.set(y, [9]);
    f.claim(9, H2);
    f.world.pulls.set(9, { ...openPull(9, H2), state: "closed", merged: true });
    await f.pass();
    f.finish("done");
    f.claim(8, H8);
    f.world.failing.add("gh:pulls-of");
    f.world.failure = new GitHubWaiting(f.now() + 3 * 60 * MIN, "primary");
    await f.pass();
    f.tick(INCIDENT_AFTER_MS + MIN);
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.count("host:merge")).toBe(0);
    expect(f.condition("unreadable")).toBeNull();
    expect(f.incidents()).toEqual([]);
    f.world.failing.clear();
    f.tick(MIN);
    await f.pass();
    expect(f.messages()).toEqual([expect.objectContaining({ pr: 9, kind: "on_server" })]);
  });

  it("77: empty range attributes its own commit", async () => {
    const f = fixture();
    const x = await deployHead(f);
    f.finish("done");
    await f.pass();
    f.world.status = { status: "absent", tail: "" };
    f.world.record = recordAt(x, [
      ...must(f.world.record).attempts,
      entry("recheck", x, "failed", { cause: "check", from: x, restoredTo: x }),
    ]);
    await f.pass();
    expect(f.messages().map((row) => [row.pr, row.kind])).toEqual([
      [7, "on_server"],
      [7, "failed"],
    ]);
  });
});

describe("build facts", () => {
  it("7: red main: author of M told once", async () => {
    const f = fixture();
    f.world.builds.set("0000000000000000000000000000000000001001", "red");
    const x = await mergeSeven(f);
    expect(f.world.builds.get(x)).toBe("red");
    await f.pass();
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({
        pr: 7,
        kind: "build_red",
        text: landingMessages.buildRed("en", 7, x),
      }),
    ]);
    expect(f.line()).toBe(text.red(x));
  });

  it("7: red outside commit: incident input", async () => {
    const f = fixture();
    const y = f.push();
    f.world.builds.set(y, "red");
    await f.pass();
    expect(f.messages()).toEqual([]);
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "build", detail: y })]);
  });

  it("56: missing build: author told after 30 minutes", async () => {
    const f = fixture();
    f.world.builds.set("0000000000000000000000000000000000001001", "none");
    const x = await mergeSeven(f);
    await f.pass();
    expect(f.line()).toBe(text.buildMissing(x, f.now()));
    expect(f.messages()).toEqual([]);
    f.tick(MISSING_BUILD_MS);
    await f.pass();
    expect(f.messages()).toEqual([
      expect.objectContaining({
        kind: "build_missing",
        text: landingMessages.buildMissing("en", 7, x, "ci.yml"),
      }),
    ]);
  });

  it("56: missing outside build: incident", async () => {
    const f = fixture();
    const y = f.push();
    f.world.builds.set(y, "none");
    await f.pass();
    f.tick(MISSING_BUILD_MS);
    await f.pass();
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "build", detail: y })]);
  });

  it("75: build fact holds no gate and is dropped when the head moves", async () => {
    const f = fixture();
    const y = f.push();
    f.world.builds.set(y, "red");
    f.world.failing.add("gh:pulls-of");
    f.claim(8, H8);
    await f.pass();
    expect(f.landings()).toEqual([expect.objectContaining({ pr: 8, state: "merged" })]);
    expect(f.incidents()).toEqual([]);
    f.clear();
    await f.pass();
    expect(f.count("gh:pulls-of")).toBe(0);
  });
});

describe("conditions", () => {
  it("18: permanent read failure is shown, with an incident after 2 hours", async () => {
    const f = fixture();
    f.world.failing.add("gh:main");
    await f.pass();
    expect(f.line()).toBe(text.unreadable("main", START));
    f.tick(INCIDENT_AFTER_MS);
    await f.pass();
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "condition", detail: "main" })]);
    f.world.failing.clear();
    await f.pass();
    expect(f.condition("unreadable")).toBeNull();
  });

  it("6a: waits while main build runs", async () => {
    const f = fixture();
    const y = f.push();
    f.world.builds.set(y, "running");
    await f.pass();
    expect(f.line()).toBe(text.buildRunning(y, START));
    expect(f.count("host:deploy")).toBe(0);
  });

  it("15: server off main waits", async () => {
    const f = fixture();
    f.world.record = recordAt(H2);
    f.world.plugins = liveAt(H2);
    await f.pass();
    expect(f.line()).toBe(text.offMain(H2));
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "condition", detail: H2 })]);
  });

  it("14: unknown record waits with an incident", async () => {
    const f = fixture();
    f.world.record = null;
    f.claim(7, H);
    await f.pass();
    expect(f.line()).toBe(text.recordUnknown);
    expect(f.calls).toEqual(["host:record"]);
    expect(f.incidents()).toEqual([expect.objectContaining({ kind: "condition" })]);
  });
});

describe("shadow", () => {
  it("writes the decision and its messages, never merges or deploys", async () => {
    const f = fixture({ mode: "shadow" });
    f.claim(7, H);
    f.world.pulls.set(7, { ...openPull(7, H), mergeableState: "dirty" });
    f.claim(8, H8);
    await f.pass();
    expect(f.line()).toBe(text.shadowMerge(8, H8));
    expect(f.messages()).toEqual([expect.objectContaining({ pr: 7, kind: "blocked" })]);
    expect(f.count("host:merge")).toBe(0);
    expect(f.landings()).toEqual([]);
  });
});

describe("31, 43: a refused target", () => {
  it.each([
    ["landing_changed", text.landingChanged],
    ["install_record", text.installRecord],
  ] as const)("%s is a problem and reads nothing", async (refusal, problem) => {
    const f = fixture({ refusal });
    f.claim(7, H);
    await f.pass();
    expect(f.calls).toEqual([]);
    expect(f.view()).toMatchObject({ problem, landing: "github" });
  });
});

describe("40: the commands (§4.6)", () => {
  type State = "merge in flight" | "deploy in flight" | "held, no landing" | "not held, no landing";
  async function reach(state: State): Promise<Fixture> {
    const f = fixture();
    if (state === "merge in flight") {
      f.world.merge = () => ({ status: "no_answer", message: "" });
      f.claim(7, H);
      await f.pass();
      return f;
    }
    if (state === "deploy in flight") {
      await deployHead(f);
      return f;
    }
    await f.pass();
    const y = f.push();
    await f.pass();
    f.finish("failed", { cause: "install", reason: "boom", restoredTo: M0 });
    await f.pass();
    expect(f.line()).toBe(text.failed(y, "boom"));
    if (state === "held, no landing") await f.act("stop");
    return f;
  }
  const states: State[] = [
    "merge in flight",
    "deploy in flight",
    "held, no landing",
    "not held, no landing",
  ];
  const cells = states.flatMap((state) =>
    (["status", "stop", "continue", "retry"] as const).map(
      (command) => [`${command} in ${state}`, state, command] as const,
    ),
  );

  it.each(cells)("%s", async (_name, state, command) => {
    const f = await reach(state);
    const heldBefore = f.hold() !== null;
    const landing =
      state === "merge in flight"
        ? text.merging(7, H)
        : state === "deploy in flight"
          ? text.deploying(must(f.lastDeploy().commit), 0)
          : null;
    const failedLine = landing === null ? text.failed(must(f.lastDeploy().commit), "boom") : null;
    if (command === "status") {
      expect(f.line()).toBe(
        landing ??
          (heldBefore
            ? `${text.stoppedByStop(f.now())}. ${text.beforeStop(must(failedLine))}`
            : failedLine),
      );
      return;
    }
    const result = await f.act(command);
    expect(result.ok).toBe(true);
    const reply = must(result.reply);
    const status = must(f.line());
    if (command === "stop") {
      expect(f.hold()).not.toBeNull();
      expect(reply).toBe(heldBefore ? `${text.alreadyStopped}. ${status}` : status);
      expect(status).toContain(text.stoppedByStop(f.now()));
    }
    if (command === "continue") {
      expect(f.hold()).toBeNull();
      expect(reply).toBe(`${heldBefore ? text.continued : text.notStopped}. ${status}`);
    }
    if (command === "retry") {
      if (landing !== null) {
        const kind = state === "merge in flight" ? "merge" : "deploy";
        expect(reply).toBe(`${text.inFlight(kind)}. ${status}`);
        expect(f.landingStore.permissions("gh")).toEqual([]);
      } else {
        const commit = must(f.lastDeploy().commit);
        expect(reply).toBe(`${text.cleared([text.clearedAttempt(commit)], heldBefore)}. ${status}`);
        expect(f.landingStore.permissions("gh")).toEqual([
          expect.objectContaining({ attemptId: f.lastDeploy().attemptId, commit }),
        ]);
      }
    }
    if (landing !== null) expect(status.startsWith(landing)).toBe(true);
  });

  it("61: stop reply reads the hold, not the old line", async () => {
    const f = fixture();
    await f.pass();
    const result = await f.act("stop");
    expect(result.reply).toBe(
      `${text.stoppedByStop(f.now())}. ${text.beforeStop(text.upToDate(M0))}`,
    );
    await f.pass();
    expect(f.line()).toBe(`${text.stoppedByStop(f.now())}. ${text.beforeStop(text.upToDate(M0))}`);
  });

  it("44, 35: retry names the exact failure and allows exactly one attempt", async () => {
    const f = await reach("not held, no landing");
    const failed = f.lastDeploy();
    await f.act("retry");
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ commit: failed.commit, retryOf: failed.attemptId });
    expect(f.starts.at(-1)).toMatchObject({ retryOf: failed.attemptId });
    f.finish("failed", { cause: "install", reason: "boom again", restoredTo: M0 });
    await f.pass();
    await f.pass();
    expect(f.count("host:deploy")).toBe(2);
    expect(f.view().canRetryLanding).toBe(true);
  });

  it("refuses the push-only retry_run and refuses retry for a push target", async () => {
    const f = fixture();
    await f.pass();
    expect(await f.act("retry")).toMatchObject({
      ok: true,
      reply: `${text.nothingToRetry}. ${text.upToDate(M0)}`,
    });
    f.setTarget({
      landing: "push",
      workflow: undefined,
      buildJobs: undefined,
      installRecord: undefined,
      deployScript: undefined,
      verify: ["./verify"],
      deploy: ["./deploy"],
      deployed: ["./deployed"],
    });
    expect(await f.act("retry")).toEqual({ ok: false, refusal: "not_allowed" });
  });
});

describe("agents' commands", () => {
  const coworker: Actor = { kind: "coworker", thread: "thr_cw", repo: REPO };
  const incident = (stopKey: string): Actor => ({
    kind: "incident",
    thread: "thr_inc",
    repo: REPO,
    stopKey,
  });
  const causes = (f: Fixture) => f.runs.holds("gh").map((hold) => hold.cause);

  async function failedDeploy(f = fixture()) {
    await f.pass();
    const commit = f.push();
    await f.pass();
    f.finish("failed", { cause: "install", reason: "boom", restoredTo: M0 });
    await f.pass();
    return { f, commit, failed: f.lastDeploy() };
  }

  it("an agent retries a commit once; a person's Retry is not counted", async () => {
    const { f, commit, failed } = await failedDeploy();
    expect(f.agentStatus()).toMatchObject({ canRetryLanding: true, retryNote: null });
    expect(await f.act("retry", coworker)).toMatchObject({ ok: true });
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ commit, retryOf: failed.attemptId });
    f.finish("failed", { cause: "install", reason: "boom again", restoredTo: M0 });
    await f.pass();
    const second = f.lastDeploy();
    expect(await f.act("retry", incident(`attempt:${second.attemptId}`))).toMatchObject({
      ok: false,
      refusal: "agent_retry_used",
      reply: expect.stringContaining(text.agentRetryUsed(commit)),
    });
    expect(await f.act("retry", coworker)).toMatchObject({
      ok: false,
      refusal: "agent_retry_used",
    });
    expect(f.agentStatus()).toMatchObject({
      canRetryLanding: false,
      retryNote: text.agentRetryUsed(commit),
    });
    expect(f.view().canRetryLanding).toBe(true);
    expect(f.landingStore.permissions("gh")).not.toContainEqual(
      expect.objectContaining({ attemptId: second.attemptId }),
    );
    expect(await f.act("retry")).toMatchObject({ ok: true });
    expect(f.landingStore.permissions("gh")).toContainEqual(
      expect.objectContaining({ attemptId: second.attemptId }),
    );

    await f.pass();
    f.finish("done");
    await f.pass();
    const next = f.push();
    await f.pass();
    f.finish("failed", { cause: "install", reason: "boom", restoredTo: commit });
    await f.pass();
    expect(f.lastDeploy()).toMatchObject({ commit: next, state: "failed" });
    expect(await f.act("retry", coworker)).toMatchObject({ ok: true });
  });

  it("an agent retry clears no back-off and no retry wait", async () => {
    const { f } = await failedDeploy();
    const row = f.db
      .prepare(`SELECT id, retryable FROM release_decisions WHERE target_id = 'gh'
        ORDER BY id DESC LIMIT 1`)
      .get() as { id: number; retryable: string };
    f.db
      .prepare("UPDATE release_decisions SET retryable = ? WHERE id = ?")
      .run(JSON.stringify({ ...JSON.parse(row.retryable), backoffs: [9], retryAt: true }), row.id);
    const until = f.now() + 60 * MIN;
    f.db
      .prepare(
        `INSERT INTO release_conditions (target_id, key, kind, pr, sha, since, count, until, updated_at)
         VALUES ('gh', 'pr:9', 'pr', 9, ?, 1, 3, ?, 1),
                ('gh', 'not-run', 'deploy_not_run', NULL, NULL, 1, 0, ?, 1)`,
      )
      .run(H, until, until);
    const conditions = () =>
      f.db
        .prepare(
          "SELECT key, count, until FROM release_conditions WHERE target_id = 'gh' ORDER BY key",
        )
        .all();
    const before = conditions();
    expect(await f.act("retry", coworker)).toMatchObject({ ok: true });
    expect(conditions()).toEqual(before);
    expect(await f.act("retry")).toMatchObject({ ok: true });
    expect(conditions()).not.toEqual(before);
  });

  it("an incident retries only the failure it answers, and not over a person's Stop", async () => {
    const { f, failed } = await failedDeploy();
    for (const key of ["attempt:other", "hold:1", `commit:${failed.commit}`])
      expect(await f.act("retry", incident(key))).toMatchObject({
        ok: false,
        refusal: "not_this_incident",
      });
    await f.act("stop", coworker);
    expect(await f.act("retry", incident(`attempt:${failed.attemptId}`))).toMatchObject({
      ok: false,
      refusal: "held_by_person",
    });
    expect(f.landingStore.permissions("gh")).toEqual([]);
    await f.act("continue", coworker);
    expect(await f.act("retry", incident(`attempt:${failed.attemptId}`))).toMatchObject({
      ok: true,
    });
    expect(f.landingStore.permissions("gh")).toEqual([
      expect.objectContaining({ attemptId: failed.attemptId }),
    ]);
  });

  it.each(["coworker", "incident"] as const)(
    "a %s retry of a deploy held after a failed restore grants that deploy and lifts its hold",
    async (who) => {
      const f = fixture();
      await deployHead(f);
      const held = f.lastDeploy();
      f.finish("not_restored", { cause: "install", plugins: ["one"] });
      await f.pass();
      const plugin = must(f.runs.holds("gh")[0]);
      expect(plugin).toMatchObject({
        cause: "plugin",
        attempt: { id: must(held.attemptId), commit: held.commit },
      });
      const actor = who === "coworker" ? coworker : incident(`hold:${plugin.generation}`);
      expect(await f.act("retry", actor)).toMatchObject({
        ok: true,
        reply: expect.stringContaining(
          text.cleared([text.clearedAttempt(must(held.commit))], false),
        ),
      });
      expect(f.runs.holds("gh")).toEqual([]);
      expect(f.landingStore.permissions("gh")).toEqual([
        expect.objectContaining({ attemptId: held.attemptId }),
      ]);
      await f.pass();
      expect(f.lastDeploy()).toMatchObject({ commit: held.commit, retryOf: held.attemptId });
    },
  );

  it("an incident's retry of a held deploy grants that deploy, not an older failure", async () => {
    const f = fixture();
    await f.pass();
    const older = f.push();
    const newer = f.push();
    await f.pass();
    const failed = f.lastDeploy();
    expect(failed).toMatchObject({ commit: newer, state: "running" });
    f.finish("failed", { cause: "install", reason: "boom", restoredTo: M0 });
    await f.pass();
    const held = f.lastDeploy();
    expect(held).toMatchObject({ commit: older, state: "running" });
    f.finish("not_restored", { cause: "install", plugins: ["one"] });
    await f.pass();
    const plugin = must(f.runs.holds("gh")[0]);
    expect(await f.act("retry", incident(`attempt:${failed.attemptId}`))).toMatchObject({
      ok: false,
      refusal: "not_this_incident",
    });
    expect(await f.act("retry", incident(`hold:${plugin.generation}`))).toMatchObject({
      ok: true,
    });
    expect(f.runs.holds("gh")).toEqual([]);
    expect(f.landingStore.permissions("gh")).toEqual([
      expect.objectContaining({ attemptId: held.attemptId }),
    ]);
  });

  it("an incident lifts only its own plugin hold; a person's Stop stays", async () => {
    const f = fixture();
    await deployHead(f);
    f.finish("not_restored", { cause: "install", plugins: ["one"] });
    await f.pass();
    const plugin = must(f.runs.holds("gh")[0]);
    expect(plugin).toMatchObject({ cause: "plugin", generation: 1 });
    expect(await f.act("continue", incident("hold:0"))).toMatchObject({
      ok: false,
      refusal: "not_this_incident",
    });
    await f.act("stop", coworker);
    expect(causes(f)).toEqual(["person", "plugin"]);
    expect(await f.act("continue", incident("hold:0"))).toMatchObject({
      ok: false,
      refusal: "held_by_person",
    });
    expect(await f.act("continue", incident(`hold:${plugin.generation}`))).toMatchObject({
      ok: true,
    });
    expect(causes(f)).toEqual(["person"]);
    expect(await f.act("continue", incident(`hold:${plugin.generation}`))).toMatchObject({
      ok: false,
      refusal: "held_by_person",
    });
    expect(await f.act("continue", coworker)).toMatchObject({ ok: true });
    expect(f.runs.holds("gh")).toEqual([]);
  });

  it("a plugin hold written after a Stop keeps the Stop", async () => {
    const f = fixture();
    await deployHead(f);
    await f.act("stop");
    f.finish("not_restored", { cause: "install", plugins: ["one"] });
    await f.pass();
    expect(f.runs.holds("gh")).toMatchObject([
      { cause: "person", generation: 1, actor: "panel" },
      { cause: "plugin", generation: 2, actor: "plugin" },
    ]);
    expect(await f.act("stop", coworker)).toMatchObject({
      ok: true,
      reply: expect.stringContaining(text.alreadyStopped),
    });
    expect(f.runs.holds("gh")[0]).toMatchObject({ generation: 1, actor: "panel" });
  });

  it("only a person in the panel reruns a push run or retries a review, and no incident stops", async () => {
    const f = fixture();
    await f.pass();
    expect(await f.act("stop", incident("hold:1"))).toMatchObject({
      ok: false,
      refusal: "not_allowed",
    });
    expect(f.runs.holds("gh")).toEqual([]);
    expect(
      await f.actAs({ action: "retry_run", targetId: "gh", attemptId: "a1" }, coworker),
    ).toMatchObject({ ok: false, refusal: "not_allowed" });
    f.claim(7, H);
    const review: ReleaseAction = { action: "retry_review", targetId: "gh", pr: 7, head: H };
    expect(await f.actAs(review, coworker)).toMatchObject({ ok: false, refusal: "not_allowed" });
    expect(await f.actAs(review, { kind: "panel" })).toMatchObject({ ok: true });
  });

  it("journals every command with its actor and outcome", async () => {
    const { f } = await failedDeploy();
    await f.act("retry", coworker);
    await f.act("retry", incident("attempt:other"));
    await f.act("stop");
    const at = f.now();
    expect(f.runs.acts("gh", 10)).toEqual([
      { actor: "panel", action: "stop", outcome: "done", at },
      { actor: "incident:thr_inc", action: "retry", outcome: "not_this_incident", at },
      { actor: "coworker:thr_cw", action: "retry", outcome: "done", at },
    ]);
  });

  it("an old hold becomes a person's hold of generation 1", () => {
    const db = new Database(":memory:");
    const at = MIGRATIONS.findIndex((sql) => sql.startsWith("CREATE TABLE release_holds"));
    expect(at).toBeGreaterThan(0);
    for (const sql of MIGRATIONS.slice(0, at)) db.exec(sql);
    db.prepare("INSERT INTO release_hold VALUES ('gh', 1, 'boom', 5), ('off', 0, NULL, 6)").run();
    for (const sql of MIGRATIONS.slice(at)) db.exec(sql);
    const runs = new ReleaseStore(db);
    expect(runs.holds("gh")).toEqual([
      {
        cause: "person",
        generation: 1,
        reason: "boom",
        actor: "before step 9",
        since: 5,
        attempt: null,
      },
    ]);
    expect(runs.holds("off")).toEqual([]);
    expect(runs.addHold("gh", "plugin", "x", "plugin", 7)).toBe(2);
    expect(runs.addHold("off", "plugin", "x", "plugin", 7)).toBe(1);
  });
});

describe("57: the cost of a pass (§14)", () => {
  it("held, nothing outstanding: no GitHub request, no process", async () => {
    const f = fixture();
    await f.pass();
    await f.act("stop");
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record"]);
  });

  it("record unknown: nothing", async () => {
    const f = fixture();
    f.world.record = null;
    await f.pass();
    expect(f.calls).toEqual(["host:record"]);
  });

  it("deploy retry time ahead: nothing", async () => {
    const f = fixture();
    await deployHead(f);
    f.finish("not_run", { cause: "busy" });
    await f.pass();
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record"]);
  });

  it("deploy running: one process", async () => {
    const f = fixture();
    await deployHead(f);
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "host:status"]);
  });

  it("merge sent, recognising: the PR and its merge commit, then the decision of the same pass", async () => {
    const f = fixture();
    f.world.merge = (input) => {
      f.land(input.number);
      return { status: "no_answer", message: "" };
    };
    f.claim(7, H);
    await f.pass();
    f.tick(DEADLINE_AFTER_START + RECOGNISE_AFTER_MS);
    f.world.status = running;
    f.clear();
    await f.pass();
    expect(f.calls).toEqual([
      "host:record",
      "gh:pull",
      "gh:parents",
      "gh:main",
      "host:chain",
      "gh:build",
      "host:deploy",
    ]);
  });

  it("deploy ended: the pass that recognises it goes on to decide", async () => {
    const f = fixture();
    await deployHead(f);
    f.finish("not_run", { cause: "busy" });
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "host:status", "host:cleanup"]);
    expect(f.line()).toBe(text.deployNotRun("busy", f.now() + RETRY_AFTER_NOT_RUN_MS));
  });

  it("38: idle pass costs one request", async () => {
    const f = fixture();
    await f.pass();
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "gh:main"]);
  });

  it("verified, a report outstanding: main and the reporting reads", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    await f.pass();
    f.finish("done");
    f.world.failing.add("gh:pulls-of");
    await f.pass();
    f.world.failing.clear();
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "host:range", "gh:pulls-of", "gh:main"]);
    expect(y).toBe(f.main());
  });

  it("failed(M), repair gate open: main, the chain and the PR reads", async () => {
    const f = fixture();
    f.world.record = recordAt(M0, [
      entry("manual", M0, "failed", { cause: "install", from: M0, restoredTo: M0 }),
    ]);
    await f.pass();
    f.claim(7, H);
    f.world.compare.set(H, "behind");
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "gh:main", "host:chain", "gh:pull", "gh:compare"]);
  });

  it("verified, gate open: main, the build and the PR reads", async () => {
    const f = fixture();
    await f.pass();
    f.claim(7, H);
    f.world.pulls.set(7, { ...openPull(7, H), mergeableState: "dirty" });
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "gh:main", "gh:build", "gh:pull"]);
  });

  it("39: waiting pass reads the chain and the builds of the walk", async () => {
    const f = fixture();
    await f.pass();
    const y = f.push();
    f.world.builds.set(y, "running");
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "gh:main", "host:chain", "gh:build"]);
  });

  it("a merge adds the rechecks, one plugin list and the PUT", async () => {
    const f = fixture();
    await f.pass();
    f.claim(7, H);
    f.clear();
    await f.pass();
    expect(f.calls.filter((name) => name === "host:plugins")).toHaveLength(2);
    expect(f.calls.slice(5)).toEqual([
      "host:plugins",
      "gh:main",
      "gh:build",
      "gh:pull",
      "host:merge",
      "gh:pull",
      "gh:parents",
    ]);
  });

  it("a deploy start adds one host call", async () => {
    const f = fixture();
    await f.pass();
    f.push();
    f.clear();
    await f.pass();
    expect(f.calls).toEqual(["host:record", "gh:main", "host:chain", "gh:build", "host:deploy"]);
  });

  it("the reporting step reads the range and resolves our own merge locally", async () => {
    const f = fixture();
    await deployHead(f);
    f.finish("done");
    f.clear();
    await f.pass();
    expect(f.calls.filter((name) => name === "host:range")).toHaveLength(1);
    expect(f.calls.filter((name) => name === "gh:pulls-of")).toHaveLength(0);
  });

  it("a build fact adds at most one commit-to-pulls read", async () => {
    const f = fixture();
    const y = f.push();
    f.world.builds.set(y, "red");
    f.clear();
    await f.pass();
    expect(f.calls.filter((name) => name === "gh:pulls-of")).toHaveLength(1);
    f.clear();
    await f.pass();
    expect(f.calls.filter((name) => name === "gh:pulls-of")).toHaveLength(0);
  });
});
