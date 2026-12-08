import { describe, expect, it } from "vitest";
import type { BuildVerdict } from "./build-verdict.mjs";
import {
  type Attempt,
  FAILED_CAUSES,
  type InstallRecord,
  type LivePlugin,
  NOT_RUN_CAUSES,
  OUTCOMES,
  type Phase,
} from "./install-record.mjs";
import {
  type Command,
  type CommandResult,
  type CommandState,
  type Decision,
  type LandingEnd,
  type LocalFacts,
  NOTHING_TO_RETRY,
  type PrDetail,
  type Read,
  type Reads,
  type ReadyPr,
  type Report,
  type Retryable,
  bootstrapReported,
  decide,
  outcomeOf,
  outstanding,
  reportOf,
  runCommand,
} from "./landing-core.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const M = "c".repeat(40);
const X = "d".repeat(40);
const H = "e".repeat(40);
const T = "2026-12-08T10:00:00.000Z";
const NOW = 1_000_000_000;
const MIN = 60_000;

function entry(phase: Phase, outcome: Attempt["outcome"], cause: string | null): Attempt {
  return {
    id: "attempt",
    commit: B,
    from: A,
    startedAt: T,
    endedAt: phase === "ended" ? T : null,
    phase,
    outcome,
    cause,
    plugins: ["one"],
    reason: null,
    restoredTo: outcome === "failed" && cause !== "prepare" ? A : null,
  };
}

function everyEntry(): [string, Attempt][] {
  const all: [string, Attempt][] = [
    ["preparing", entry("preparing", null, null)],
    ["installing", entry("installing", null, null)],
  ];
  for (const outcome of OUTCOMES) {
    const causes: (string | null)[] =
      outcome === "failed"
        ? [...FAILED_CAUSES]
        : outcome === "not_run"
          ? [...NOT_RUN_CAUSES, "future"]
          : [null];
    for (const cause of causes)
      all.push([
        `ended ${outcome}${cause === null ? "" : ` ${cause}`}`,
        entry("ended", outcome, cause),
      ]);
  }
  return all;
}

const notRun2: LandingEnd = { state: "not_run", retryAfterMs: 2 * MIN, blocked: false };
const stoppedNoResult: LandingEnd = {
  state: "stopped",
  stop: { kind: "ended_without_result", commit: B },
};

describe("outcomeOf: every phase, outcome and cause", () => {
  const table: Record<string, LandingEnd> = {
    preparing: notRun2,
    installing: stoppedNoResult,
    "ended done": { state: "done" },
    "ended failed check": { state: "failed" },
    "ended failed install": { state: "failed" },
    "ended failed prepare": { state: "failed" },
    "ended not_restored": {
      state: "stopped",
      stop: { kind: "not_restored", commit: B, plugins: ["one"] },
    },
    "ended not_run superseded": notRun2,
    "ended not_run already_failed": notRun2,
    "ended not_run blocked": { state: "not_run", retryAfterMs: 30 * MIN, blocked: true },
    "ended not_run resources": notRun2,
    "ended not_run interrupted": notRun2,
    "ended not_run refused": notRun2,
    "ended not_run future": notRun2,
    "ended interrupted": stoppedNoResult,
  };

  it("has a row for every combination and no other", () => {
    expect(Object.keys(table).sort()).toEqual(
      everyEntry()
        .map(([name]) => name)
        .sort(),
    );
  });

  it.each(everyEntry())("%s", (name, value) => {
    expect(outcomeOf(value)).toEqual(table[name]);
  });

  it("treats a missing entry as an attempt that did not run", () => {
    expect(outcomeOf(undefined)).toEqual(notRun2);
  });
});

describe("reportOf: every phase, outcome and cause", () => {
  const none = null;
  const incidentOnly: Report = { tell: null, incident: true, stop: null };
  const table: Record<string, Report | null> = {
    preparing: none,
    installing: none,
    "ended done": { tell: "on_server", incident: false, stop: null },
    "ended failed check": { tell: "failed", incident: false, stop: null },
    "ended failed install": { tell: "failed", incident: false, stop: null },
    "ended failed prepare": incidentOnly,
    "ended not_restored": {
      tell: "not_restored",
      incident: true,
      stop: { kind: "not_restored", commit: B, plugins: ["one"] },
    },
    "ended not_run superseded": none,
    "ended not_run already_failed": none,
    "ended not_run blocked": none,
    "ended not_run resources": none,
    "ended not_run interrupted": none,
    "ended not_run refused": none,
    "ended not_run future": none,
    "ended interrupted": {
      tell: null,
      incident: true,
      stop: { kind: "ended_without_result", commit: B },
    },
  };

  it("has a row for every combination and no other", () => {
    expect(Object.keys(table).sort()).toEqual(
      everyEntry()
        .map(([name]) => name)
        .sort(),
    );
  });

  it.each(everyEntry())("%s", (name, value) => {
    expect(reportOf(value)).toEqual(table[name]);
  });

  it("lists outstanding attempts oldest first, three at a time, never a not_run", () => {
    const ids = ["1", "2", "3", "4", "5"];
    const attempts = ids.map((id) => ({ ...entry("ended", "done", null), id }));
    attempts.splice(1, 0, { ...entry("ended", "not_run", "blocked"), id: "skip" });
    const value: InstallRecord = { ...baseRecord(A), attempts };
    expect(outstanding(value, new Set(["1"])).map((a) => a.id)).toEqual(["2", "3", "4"]);
  });

  it("marks only ended attempts as reported in a target's first pass", () => {
    const finished = { ...entry("ended", "done", null), id: "old" };
    const running = { ...entry("installing", null, null), id: "by-hand" };
    expect(bootstrapReported({ ...baseRecord(A), attempts: [finished, running] })).toEqual(["old"]);
  });
});

describe("runCommand: every state and command", () => {
  const grantable: Retryable = { attempt: { id: "f", commit: B }, backoffs: [7], retryAt: false };
  const line = { kind: "up_to_date", sha: M } as const;
  const landings = {
    none: null,
    merge: { kind: "merge", pr: 7, sha: H },
    deploy: { kind: "deploy", sha: M },
  } as const;
  const states: [string, CommandState][] = [];
  for (const [landingName, landing] of Object.entries(landings))
    for (const held of [false, true])
      for (const retry of ["empty", "grantable"] as const)
        states.push([
          `${landingName}, ${held ? "held" : "not held"}, ${retry}`,
          {
            landing,
            hold: held ? { reason: null } : null,
            decision: { line, retryable: retry === "empty" ? NOTHING_TO_RETRY : grantable },
          },
        ]);
  const commands: Command[] = ["status", "stop", "continue", "retry"];

  type Cell = Pick<CommandResult, "effect" | "note">;
  const none = { kind: "none" } as const;
  const cell = (landing: string, held: boolean, retry: string, command: Command): Cell => {
    switch (command) {
      case "status":
        return { effect: none, note: null };
      case "stop":
        return held
          ? { effect: none, note: { kind: "already_stopped" } }
          : { effect: { kind: "hold" }, note: { kind: "stopped_by_stop" } };
      case "continue":
        return held
          ? { effect: { kind: "clear_hold" }, note: { kind: "continued" } }
          : { effect: none, note: { kind: "not_stopped" } };
      case "retry":
        if (landing !== "none")
          return {
            effect: none,
            note: { kind: "in_flight", landing: landing === "merge" ? "merge" : "deploy" },
          };
        if (retry === "empty") return { effect: none, note: { kind: "nothing_to_retry" } };
        return {
          effect: { kind: "grant", retryable: grantable },
          note: { kind: "cleared", retryable: grantable, stillHeld: held },
        };
    }
  };

  const cells = states.flatMap(([name, state]) =>
    commands.map((command) => [`${command} when ${name}`, state, command] as const),
  );

  it("covers 3 landings x 2 holds x 2 retry sets x 4 commands", () => {
    expect(cells).toHaveLength(48);
  });

  it.each(cells)("%s", (name, state, command) => {
    const [landing = "", heldText = "", retry = ""] = name.split(" when ")[1]!.split(", ");
    const result = runCommand(state, command);
    expect({ effect: result.effect, note: result.note }).toEqual(
      cell(landing, heldText === "held", retry, command),
    );
    const heldAfter =
      command === "stop" ? true : command === "continue" ? false : state.hold !== null;
    if (state.landing !== null) {
      expect(result.status[0]).toEqual({ kind: "landing", landing: state.landing });
      expect(result.status.some((part) => part.kind === "held")).toBe(heldAfter);
    } else if (heldAfter) {
      expect(result.status).toEqual([
        { kind: "held", reason: null },
        { kind: "before_stop", line },
      ]);
    } else {
      expect(result.status).toEqual([{ kind: "decision", line }]);
    }
  });
});

function baseRecord(at: string, attempts: Attempt[] = []): InstallRecord {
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

const clean: PrDetail = { open: true, draft: false, base: "main", head: H, mergeable: "clean" };

interface World {
  main?: string;
  builds?: Record<string, BuildVerdict>;
  chain?: { base: string; commits: string[] } | { offMain: string };
  live?: LivePlugin[];
  prs?: Record<number, PrDetail>;
  contains?: Record<string, boolean>;
  unreadable?: string[];
}

function reads(world: World) {
  const calls: string[] = [];
  const answer = <T>(fact: string, value: T | undefined): Promise<Read<T>> => {
    calls.push(fact);
    if (value === undefined || world.unreadable?.includes(fact))
      return Promise.resolve({ ok: false, fact });
    return Promise.resolve({ ok: true, value });
  };
  const source: Reads = {
    main: () => answer("main", world.main),
    build: (sha) => answer(`build ${sha.slice(0, 1)}`, world.builds?.[sha]),
    chain: () =>
      answer(
        "chain",
        world.chain === undefined
          ? undefined
          : "offMain" in world.chain
            ? { offMain: true as const, commit: world.chain.offMain }
            : { offMain: false as const, ...world.chain },
      ),
    plugins: () => answer("plugins", world.live),
    pr: (pr) => answer(`pr ${pr}`, world.prs?.[pr]),
    contains: (head) => answer(`contains ${head.slice(0, 1)}`, world.contains?.[head]),
  };
  return { source, calls };
}

function local(overrides: Partial<LocalFacts> = {}): LocalFacts {
  return {
    now: NOW,
    landing: false,
    hold: null,
    record: baseRecord(M),
    permissions: new Set(),
    retryAt: null,
    reported: new Set(),
    owedFacts: [],
    previousRetryable: NOTHING_TO_RETRY,
    missingSince: null,
    ready: [],
    ...overrides,
  };
}

const ready = (pr: number, head = H, more: Partial<ReadyPr> = {}): ReadyPr => ({
  pr,
  head,
  backoffUntil: null,
  detail: null,
  detailAt: null,
  ...more,
});

const failedAttempt = (id: string, commit: string, cause = "install", restoredTo = A): Attempt => ({
  ...entry("ended", "failed", cause),
  id,
  commit,
  restoredTo: cause === "prepare" ? null : restoredTo,
});

const doneAttempt = (id: string, commit: string): Attempt => ({
  ...entry("ended", "done", null),
  id,
  commit,
});

const atWith = (at: string, ...attempts: Attempt[]) => baseRecord(at, attempts);

interface Row {
  name: string;
  local: LocalFacts;
  world: World;
  action: Decision["action"];
  line: Decision["line"]["kind"];
  calls: string[];
  retryable?: Partial<Retryable>;
  mismatch?: boolean;
}

const prevRetry: Retryable = { attempt: { id: "old", commit: X }, backoffs: [], retryAt: false };
const verifiedGreen: World = {
  main: M,
  builds: { [M]: "green" },
  live: liveAt(M),
  prs: { 7: clean },
};

const rows: Row[] = [
  {
    name: "a live landing waits for its recognition",
    local: local({ landing: true, previousRetryable: prevRetry }),
    world: {},
    action: { kind: "wait" },
    line: "landing",
    calls: [],
    retryable: prevRetry,
  },
  {
    name: "a hold waits and keeps the previous retry set",
    local: local({ hold: { reason: null }, previousRetryable: prevRetry }),
    world: {},
    action: { kind: "wait" },
    line: "held",
    calls: [],
    retryable: prevRetry,
  },
  {
    name: "an unknown record waits",
    local: local({ record: null }),
    world: {},
    action: { kind: "wait" },
    line: "record_unknown",
    calls: [],
  },
  {
    name: "a retry time ahead waits without a read",
    local: local({ retryAt: { at: NOW + 1, blocked: false } }),
    world: {},
    action: { kind: "wait" },
    line: "retry_at",
    calls: [],
    retryable: { retryAt: true },
  },
  {
    name: "a retry time passed reads on",
    local: local({ retryAt: { at: NOW, blocked: false } }),
    world: { main: M },
    action: { kind: "idle" },
    line: "up_to_date",
    calls: ["main"],
  },
  {
    name: "an unreadable head waits",
    local: local(),
    world: {},
    action: { kind: "wait" },
    line: "unreadable",
    calls: ["main"],
  },
  {
    name: "idle costs one read",
    local: local(),
    world: { main: M },
    action: { kind: "idle" },
    line: "up_to_date",
    calls: ["main"],
  },
  {
    name: "an outstanding report with no ready PR waits instead of idling",
    local: local({ record: atWith(M, doneAttempt("d", M)) }),
    world: verifiedGreen,
    action: { kind: "wait" },
    line: "up_to_date",
    calls: ["main"],
  },
  {
    name: "an outstanding report holds the gate without a build read",
    local: local({ record: atWith(M, doneAttempt("d", M)), ready: [ready(7)] }),
    world: verifiedGreen,
    action: { kind: "wait" },
    line: "up_to_date",
    calls: ["main"],
  },
  {
    name: "a reported attempt does not hold the gate",
    local: local({ record: atWith(M, doneAttempt("d", M)), reported: new Set(["d"]) }),
    world: verifiedGreen,
    action: { kind: "idle" },
    line: "up_to_date",
    calls: ["main"],
  },
  {
    name: "an unreported red build of an earlier head holds the normal gate (r4-11)",
    local: local({ ready: [ready(7)], owedFacts: [`build:${X}:red`] }),
    world: verifiedGreen,
    action: { kind: "wait" },
    line: "up_to_date",
    calls: ["main"],
  },
  {
    name: "an unreported red build of an earlier head holds the repair gate (r4-11)",
    local: local({ ready: [ready(7)], record: baseRecord(A), owedFacts: [`build:${X}:red`] }),
    world: {
      main: M,
      chain: { base: A, commits: [M] },
      builds: { [M]: "red" },
      contains: { [H]: true },
    },
    action: { kind: "wait" },
    line: "not_deployable",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "an unreported failed restore waits before any read, however many reports are due (r4-6)",
    local: local({
      record: atWith(A, doneAttempt("1", A), doneAttempt("2", A), doneAttempt("3", A), {
        ...entry("ended", "not_restored", null),
        id: "n",
        commit: M,
      }),
    }),
    world: verifiedGreen,
    action: { kind: "wait" },
    line: "stop_pending",
    calls: [],
  },
  {
    name: "an unreported interruption waits before any read (r4-6)",
    local: local({
      record: atWith(A, { ...entry("ended", "interrupted", null), id: "i", commit: M }),
    }),
    world: verifiedGreen,
    action: { kind: "wait" },
    line: "stop_pending",
    calls: [],
  },
  {
    name: "a run by hand still preparing does not close the normal gate (r4-5)",
    local: local({
      record: atWith(M, doneAttempt("d", M), {
        ...entry("preparing", null, null),
        id: "by-hand",
        commit: M,
      }),
      reported: new Set(["d"]),
      ready: [ready(7)],
    }),
    world: verifiedGreen,
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "normal" },
    line: "merging",
    calls: ["main", "build c", "pr 7", "plugins"],
  },
  {
    name: "a trusted green head merges the ready PR",
    local: local({ ready: [ready(7)] }),
    world: verifiedGreen,
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "normal" },
    line: "merging",
    calls: ["main", `build c`, "pr 7", "plugins"],
  },
  {
    name: "a running build waits",
    local: local({ ready: [ready(7)] }),
    world: { ...verifiedGreen, builds: { [M]: "running" } },
    action: { kind: "wait" },
    line: "build_running",
    calls: ["main", "build c"],
  },
  {
    name: "a build missing for less than 30 minutes waits",
    local: local({ ready: [ready(7)], missingSince: { sha: M, since: NOW - 29 * MIN } }),
    world: { ...verifiedGreen, builds: { [M]: "none" } },
    action: { kind: "wait" },
    line: "build_missing",
    calls: ["main", "build c"],
  },
  {
    name: "a build missing for 30 minutes opens the repair gate",
    local: local({ ready: [ready(7)], missingSince: { sha: M, since: NOW - 30 * MIN } }),
    world: { ...verifiedGreen, builds: { [M]: "none" }, contains: { [H]: true } },
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "repair" },
    line: "merging",
    calls: ["main", "build c", "pr 7", "contains e"],
  },
  {
    name: "a red head merges only a PR that contains it",
    local: local({ ready: [ready(7)] }),
    world: { ...verifiedGreen, builds: { [M]: "red" }, contains: { [H]: false } },
    action: { kind: "wait" },
    line: "not_deployable",
    calls: ["main", "build c", "pr 7", "contains e"],
  },
  {
    name: "a red head with a stale receipt still merges the fix without reading the server",
    local: local({ ready: [ready(7)] }),
    world: {
      ...verifiedGreen,
      builds: { [M]: "red" },
      live: liveAt(M, true),
      contains: { [H]: true },
    },
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "repair" },
    line: "merging",
    calls: ["main", "build c", "pr 7", "contains e"],
  },
  {
    name: "a known prepare failure of the head opens the repair gate without a build read",
    local: local({
      ready: [ready(7)],
      record: baseRecord(M, [failedAttempt("f", M, "prepare")]),
      reported: new Set(["f"]),
    }),
    world: { ...verifiedGreen, chain: { base: M, commits: [] }, contains: { [H]: true } },
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "repair" },
    line: "merging",
    calls: ["main", "chain", "pr 7", "contains e"],
    retryable: { attempt: { id: "f", commit: M } },
  },
  {
    name: "a permitted prepare failure of the verified head deploys it once and never merges first (r4-9)",
    local: local({
      ready: [ready(7)],
      record: atWith(M, doneAttempt("d", M), failedAttempt("f", M, "prepare")),
      reported: new Set(["d", "f"]),
      permissions: new Set(["f"]),
    }),
    world: { ...verifiedGreen, chain: { base: M, commits: [] } },
    action: { kind: "deploy", commit: M, retryOf: "f" },
    line: "deploying",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "a prepare failure of the verified head with no ready PR offers Retry instead of idling (r4-9)",
    local: local({
      record: atWith(M, doneAttempt("d", M), failedAttempt("f", M, "prepare")),
      reported: new Set(["d", "f"]),
    }),
    world: { ...verifiedGreen, chain: { base: M, commits: [] } },
    action: { kind: "wait" },
    line: "not_deployable",
    calls: ["main", "chain"],
    retryable: { attempt: { id: "f", commit: M } },
  },
  {
    name: "a failed descendant does not revive a failed re-check of the head (r4-8)",
    local: local({
      ready: [ready(7)],
      record: atWith(
        M,
        doneAttempt("d", M),
        failedAttempt("f", M, "check", M),
        failedAttempt("y", X, "install", M),
      ),
      reported: new Set(["d", "f", "y"]),
      permissions: new Set(["f"]),
    }),
    world: { ...verifiedGreen, chain: { base: M, commits: [] } },
    action: { kind: "deploy", commit: M, retryOf: "f" },
    line: "deploying",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "an attempt that died while installing blocks its commit until Retry names it (r4-2)",
    local: local({
      record: atWith(A, failedAttempt("f", M), {
        ...entry("installing", null, null),
        id: "died",
        commit: M,
      }),
      reported: new Set(["f"]),
      permissions: new Set(["f"]),
    }),
    world: { main: M, chain: { base: A, commits: [M] }, builds: { [M]: "green", [A]: "green" } },
    action: { kind: "deploy", commit: A, retryOf: null },
    line: "deploying",
    calls: ["main", "chain", "build a"],
    retryable: { attempt: { id: "died", commit: M } },
  },
  {
    name: "an interrupted attempt blocks its commit after its report (r4-2)",
    local: local({
      record: atWith(A, failedAttempt("f", M), {
        ...entry("ended", "interrupted", null),
        id: "cut",
        commit: M,
      }),
      reported: new Set(["f", "cut"]),
      permissions: new Set(["f"]),
    }),
    world: { main: M, chain: { base: A, commits: [M] }, builds: { [M]: "green", [A]: "green" } },
    action: { kind: "deploy", commit: A, retryOf: null },
    line: "deploying",
    calls: ["main", "chain", "build a"],
    retryable: { attempt: { id: "cut", commit: M } },
  },
  {
    name: "an outstanding report keeps the repair gate closed",
    local: local({ ready: [ready(7)], record: atWith(A, doneAttempt("d", A)) }),
    world: { main: M, chain: { base: A, commits: [M] }, builds: { [M]: "red" } },
    action: { kind: "wait" },
    line: "not_deployable",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "a server that differs from its record deploys the head again",
    local: local({ ready: [ready(7)] }),
    world: { ...verifiedGreen, live: liveAt(M, true), chain: { base: M, commits: [] } },
    action: { kind: "deploy", commit: M, retryOf: null },
    line: "deploying",
    calls: ["main", "build c", "pr 7", "plugins", "chain"],
    mismatch: true,
  },
  {
    name: "a newer green head is deployed",
    local: local({ record: baseRecord(A) }),
    world: { main: M, chain: { base: A, commits: [M, X] }, builds: { [M]: "green" } },
    action: { kind: "deploy", commit: M, retryOf: null },
    line: "deploying",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "a red head falls back to the newest green commit above the server",
    local: local({ record: baseRecord(A) }),
    world: { main: M, chain: { base: A, commits: [M, X] }, builds: { [M]: "red", [X]: "green" } },
    action: { kind: "deploy", commit: X, retryOf: null },
    line: "deploying",
    calls: ["main", "chain", "build c", "build d"],
  },
  {
    name: "a failed head is skipped without a build read and offered for Retry",
    local: local({ record: baseRecord(A, [failedAttempt("f", M)]), reported: new Set(["f"]) }),
    world: { main: M, chain: { base: A, commits: [M, X] }, builds: { [X]: "green" } },
    action: { kind: "deploy", commit: X, retryOf: null },
    line: "deploying",
    calls: ["main", "chain", "build d"],
    retryable: { attempt: { id: "f", commit: M } },
  },
  {
    name: "a permitted failed head is deployed once with the permission",
    local: local({
      record: baseRecord(A, [failedAttempt("f", M)]),
      reported: new Set(["f"]),
      permissions: new Set(["f"]),
    }),
    world: { main: M, chain: { base: A, commits: [M] }, builds: { [M]: "green" } },
    action: { kind: "deploy", commit: M, retryOf: "f" },
    line: "deploying",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "two failed commits: Retry names the newest",
    local: local({
      record: baseRecord(A, [failedAttempt("old", X), failedAttempt("new", M)]),
      reported: new Set(["old", "new"]),
    }),
    world: { main: M, chain: { base: A, commits: [M, X] } },
    action: { kind: "wait" },
    line: "not_deployable",
    calls: ["main", "chain"],
    retryable: { attempt: { id: "new", commit: M } },
  },
  {
    name: "nothing deployable while the head builds waits for it",
    local: local({ record: baseRecord(A) }),
    world: { main: M, chain: { base: A, commits: [M] }, builds: { [M]: "running" } },
    action: { kind: "wait" },
    line: "build_running",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "nothing deployable and a red head merges a fix based on it",
    local: local({ record: baseRecord(A), ready: [ready(7)] }),
    world: {
      main: M,
      chain: { base: A, commits: [M] },
      builds: { [M]: "red" },
      prs: { 7: clean },
      contains: { [H]: true },
    },
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "repair" },
    line: "merging",
    calls: ["main", "chain", "build c", "pr 7", "contains e"],
  },
  {
    name: "a server off main waits",
    local: local({ record: baseRecord(A) }),
    world: { main: M, chain: { offMain: A } },
    action: { kind: "wait" },
    line: "off_main",
    calls: ["main", "chain"],
  },
  {
    name: "a mixed record at the head deploys the head",
    local: local({
      record: {
        ...baseRecord(M),
        plugins: { ...baseRecord(M).plugins, two: { commit: null, rootDir: null } },
      },
    }),
    world: { main: M, chain: { base: M, commits: [] }, builds: { [M]: "green" } },
    action: { kind: "deploy", commit: M, retryOf: null },
    line: "deploying",
    calls: ["main", "chain", "build c"],
  },
  {
    name: "the re-check of the installed head failed: repair gate",
    local: local({
      record: baseRecord(M, [failedAttempt("f", M)]),
      reported: new Set(["f"]),
      ready: [ready(7)],
    }),
    world: { main: M, chain: { base: M, commits: [] }, prs: { 7: clean }, contains: { [H]: true } },
    action: { kind: "merge", pr: 7, head: H, main: M, gate: "repair" },
    line: "merging",
    calls: ["main", "chain", "pr 7", "contains e"],
    retryable: { attempt: { id: "f", commit: M } },
  },
  {
    name: "an unreadable PR waits",
    local: local({ ready: [ready(7)] }),
    world: { ...verifiedGreen, prs: {} },
    action: { kind: "wait" },
    line: "unreadable",
    calls: ["main", "build c", "pr 7"],
  },
];

describe("decide: one row per branch of the rule", () => {
  it.each(rows)("$name", async (row) => {
    const { source, calls } = reads(row.world);
    const decision = await decide(row.local, source);
    expect(decision.action).toEqual(row.action);
    expect(decision.line.kind).toBe(row.line);
    expect(calls).toEqual(row.calls);
    if (row.retryable !== undefined) expect(decision.retryable).toMatchObject(row.retryable);
    expect(decision.observed.mismatch).toBe(row.mismatch ?? false);
  });

  it("names why each ready PR was skipped", async () => {
    const detail = (more: Partial<PrDetail>): PrDetail => ({ ...clean, ...more });
    const prs: Record<number, PrDetail> = {
      1: detail({ open: false }),
      2: detail({ draft: true }),
      3: detail({ base: "dev" }),
      4: detail({ head: X }),
      5: detail({ mergeable: "dirty" }),
    };
    const fresh = (pr: number, more: Partial<PrDetail>) =>
      ready(pr, H, { detail: detail(more), detailAt: NOW - MIN });
    const queue = [
      ready(1),
      ready(2),
      ready(3),
      ready(4),
      ready(5),
      fresh(6, { mergeable: "blocked" }),
      fresh(8, { mergeable: "unknown" }),
      ready(9, H, { backoffUntil: NOW + MIN }),
      ready(10, H, { detail: clean, detailAt: NOW - 11 * MIN }),
    ];
    const { source, calls } = reads({ ...verifiedGreen, prs });
    const decision = await decide(local({ ready: queue }), source);
    expect(calls.filter((c) => c.startsWith("pr"))).toEqual([
      "pr 1",
      "pr 2",
      "pr 3",
      "pr 4",
      "pr 5",
    ]);
    expect(decision.line).toEqual({
      kind: "none_mergeable",
      skipped: [
        { pr: 1, reason: "closed" },
        { pr: 2, reason: "draft" },
        { pr: 3, reason: "base" },
        { pr: 4, reason: "head_changed" },
        { pr: 5, reason: "conflict" },
        { pr: 6, reason: "blocked" },
        { pr: 8, reason: "unknown_mergeability" },
        { pr: 9, reason: "backoff" },
        { pr: 10, reason: "not_read" },
      ],
    });
    expect(decision.retryable.backoffs).toEqual([9]);
  });

  it("reaches a sixth PR behind five blocked ones in the next pass when the read times are kept (r4-16)", async () => {
    const blocked: PrDetail = { ...clean, mergeable: "blocked" };
    const prs: Record<number, PrDetail> = {
      1: blocked,
      2: blocked,
      3: blocked,
      4: blocked,
      5: blocked,
      6: clean,
    };
    const queue = [1, 2, 3, 4, 5, 6].map((pr) => ready(pr));
    const first = await decide(local({ ready: queue }), reads({ ...verifiedGreen, prs }).source);
    expect(first.line.kind).toBe("none_mergeable");
    const kept = new Map(first.observed.details);
    const again = queue.map((pr) => {
      const detail = kept.get(pr.pr);
      return detail === undefined ? pr : { ...pr, detail, detailAt: NOW };
    });
    const second = await decide(
      local({ now: NOW + MIN, ready: again }),
      reads({ ...verifiedGreen, prs }).source,
    );
    expect(second.action).toMatchObject({ kind: "merge", pr: 6 });
  });

  it("reads the PRs read longest ago first, and merges the oldest mergeable one", async () => {
    const queue = [
      ready(1, H, { detail: { ...clean, mergeable: "blocked" }, detailAt: NOW - 2 * MIN }),
      ready(2, H, { detail: clean, detailAt: NOW - 9 * MIN }),
    ];
    const { source, calls } = reads({ ...verifiedGreen, prs: { 1: clean, 2: clean } });
    const decision = await decide(local({ ready: queue }), source);
    expect(calls.filter((c) => c.startsWith("pr"))).toEqual(["pr 2", "pr 1"]);
    expect(decision.action).toMatchObject({ kind: "merge", pr: 1 });
  });
});
