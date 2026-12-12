import Database from "better-sqlite3";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { MIGRATIONS } from "../schema.js";
import { repoChanged } from "./contract.js";
import { type Action, type Line, NOTHING_TO_RETRY, type Retryable } from "./landing-core.js";
import {
  DEADLINE_MARGIN_MS,
  KEEP_MS,
  LEASE_MS,
  type Lease,
  LandingStore,
  ReleaseStore,
  type actionSchema,
  type lineSchema,
  type retryableSchema,
} from "./store.js";

const TARGET = "gh";
const REPO = "o/gh";
const M = "a".repeat(40);
const G = "b".repeat(40);
const H = "c".repeat(40);
const X = "d".repeat(40);

function setup(now = 0) {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  const store = new LandingStore(db);
  const lease = must(store.takeLease(TARGET, "tok", now));
  return { db, store, lease, releases: new ReleaseStore(db) };
}

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("missing value");
  return value;
}

function count(db: Database.Database, table: string): number {
  return must(db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()).n;
}

const merge = (attemptId: string) => ({ attemptId, repo: "o/r", pr: 7, head: H, base: M });
const wait = (line: Line, retryable: Retryable = NOTHING_TO_RETRY) => ({
  action: { kind: "wait" } as const,
  line,
  retryable,
});

describe("target lease", () => {
  it("is held by one token until it expires", () => {
    const { store } = setup(0);
    expect(store.takeLease(TARGET, "other", LEASE_MS - 1)).toBeNull();
    expect(store.takeLease(TARGET, "tok", 10)).toEqual({ targetId: TARGET, token: "tok" });
    const other = must(store.takeLease(TARGET, "other", 10 + LEASE_MS));
    expect(store.holdsLease(other, 10 + LEASE_MS)).toBe(true);
    expect(store.holdsLease({ targetId: TARGET, token: "tok" }, 10 + LEASE_MS)).toBe(false);
  });

  it("is renewed and released only by its token", () => {
    const { store, lease } = setup(0);
    const stranger: Lease = { targetId: TARGET, token: "x" };
    expect(store.renewLease(stranger, 1)).toBe(false);
    expect(store.renewLease(lease, LEASE_MS - 1)).toBe(true);
    expect(store.holdsLease(lease, 2 * LEASE_MS - 2)).toBe(true);
    store.releaseLease(stranger);
    expect(store.holdsLease(lease, 1)).toBe(true);
    store.releaseLease(lease);
    expect(store.holdsLease(lease, 1)).toBe(false);
    expect(store.renewLease(lease, 1)).toBe(false);
    expect(store.takeLease(TARGET, "x", 1)).not.toBeNull();
  });

  it("stale worker after lease loss writes nothing", () => {
    const { db, store, lease } = setup(0);
    const late = LEASE_MS + 1;
    must(store.takeLease(TARGET, "next", late));
    expect(store.insertMerge(lease, merge("m1"), late)).toBe(false);
    expect(
      store.insertDeploy(lease, { attemptId: "d1", commit: G, retryOf: null, repo: REPO }, late),
    ).toBe(false);
    expect(store.putCondition(lease, { kind: "build_missing", sha: M, since: 1 }, late)).toBe(
      false,
    );
    expect(store.deleteCondition(lease, "build_missing", late)).toBe(false);
    expect(store.writeDecision(lease, "live", wait({ kind: "record_unknown" }), late)).toBe(
      "fenced",
    );
    expect(
      store.report(
        lease,
        { fact: { kind: "attempt", id: "a1" }, messages: [], incidents: [] },
        late,
      ),
    ).toBe("fenced");
    expect(store.bootstrap(lease, ["a1"], late)).toBe(false);
    expect(
      store.appendIncidents(lease, [{ key: "k", kind: "condition", detail: null }], late),
    ).toBeNull();
    expect(store.dropRetries(lease, new Set(), late)).toBeNull();
    expect(store.prune(lease, new Set(), late)).toBeNull();
    for (const table of [
      "release_landings",
      "release_conditions",
      "release_decisions",
      "release_reported",
      "release_incidents",
      "release_deploy_repos",
    ])
      expect(count(db, table)).toBe(0);
  });

  it("stale worker cannot end or answer a landing after lease loss", () => {
    const { store, lease } = setup(0);
    expect(store.insertMerge(lease, merge("m1"), 0)).toBe(true);
    const late = LEASE_MS + 1;
    must(store.takeLease(TARGET, "next", late));
    expect(store.recordMergeAnswer(lease, "m1", 200, late)).toBe(false);
    expect(store.endMerge(lease, "m1", { state: "not_merged" }, late)).toBe(false);
    expect(store.liveLanding(TARGET)).toMatchObject({ state: "sending", answerStatus: null });
  });
});

describe("landing admission", () => {
  it("inserts a landing with our lease, no hold, no live landing and no live run", () => {
    const { store, lease, releases } = setup(0);
    expect(store.insertMerge(lease, merge("m1"), 1)).toBe(true);
    expect(store.insertMerge(lease, merge("m2"), 2)).toBe(false);
    expect(
      store.insertDeploy(lease, { attemptId: "d1", commit: G, retryOf: null, repo: REPO }, 2),
    ).toBe(false);
    expect(store.endMerge(lease, "m1", { state: "not_merged" }, 3)).toBe(true);

    releases.addHold(TARGET, "plugin", "restore failed", "plugin", 4);
    expect(store.insertMerge(lease, merge("m3"), 5)).toBe(false);
    releases.liftHolds(TARGET, ["plugin"]);

    expect(
      releases.insertRun(
        { targetId: TARGET, attemptId: "run1", baseSha: M, heads: [], mode: "shadow" },
        7,
      ),
    ).toBe(true);
    expect(store.insertMerge(lease, merge("m4"), 8)).toBe(false);
    expect(store.landing(TARGET, "m4")).toBeNull();
  });

  it("refuses a landing whose deadline would already have passed", () => {
    const { store, lease } = setup(0);
    expect(store.insertMerge(lease, merge("m1"), LEASE_MS - DEADLINE_MARGIN_MS)).toBe(false);
    expect(store.insertMerge(lease, merge("m1"), LEASE_MS - DEADLINE_MARGIN_MS - 1)).toBe(true);
  });

  it("stores the deadline as lease expiry minus 60 s, unmoved by a renewal", () => {
    const { store, lease } = setup(1_000);
    expect(
      store.insertDeploy(lease, { attemptId: "d1", commit: G, retryOf: "f1", repo: REPO }, 2_000),
    ).toBe(true);
    expect(store.renewLease(lease, 3_000)).toBe(true);
    expect(store.liveLanding(TARGET)).toEqual({
      kind: "deploy",
      targetId: TARGET,
      attemptId: "d1",
      state: "running",
      commit: G,
      startedAt: 2_000,
      retryOf: "f1",
      deadline: 1_000 + LEASE_MS - DEADLINE_MARGIN_MS,
      detail: null,
      createdAt: 2_000,
      endedAt: null,
    });
  });

  it("other targets do not block each other", () => {
    const { store, lease } = setup(0);
    const other = must(store.takeLease("other", "tok2", 0));
    expect(store.insertMerge(lease, merge("m1"), 1)).toBe(true);
    expect(store.insertMerge(other, merge("m1"), 1)).toBe(true);
  });
});

describe("landing states", () => {
  it("moves a merge only from sending to an end", () => {
    const { store, lease } = setup(0);
    store.insertMerge(lease, merge("m1"), 1);
    expect(store.recordMergeAnswer(lease, "m1", 200, 2)).toBe(true);
    expect(store.recordMergeAnswer(lease, "m1", 500, 3)).toBe(false);
    expect(store.endDeploy(lease, "m1", "done", null, 4)).toBe(false);
    expect(store.endMerge(lease, "m1", { state: "merged", mergeSha: X, parentSha: M }, 5)).toBe(
      true,
    );
    expect(store.endMerge(lease, "m1", { state: "not_merged" }, 6)).toBe(false);
    expect(store.liveLanding(TARGET)).toBeNull();
    expect(store.landing(TARGET, "m1")).toMatchObject({
      kind: "merge",
      state: "merged",
      mergeSha: X,
      parentSha: M,
      answerStatus: 200,
      answerAt: 2,
      endedAt: 5,
    });
  });

  it("moves a deploy only from running to an end", () => {
    const { store, lease } = setup(0);
    store.insertDeploy(lease, { attemptId: "d1", commit: G, retryOf: null, repo: REPO }, 1);
    expect(store.endMerge(lease, "d1", { state: "stopped", detail: "x" }, 2)).toBe(false);
    expect(store.recordMergeAnswer(lease, "d1", 200, 2)).toBe(false);
    expect(store.endDeploy(lease, "d1", "stopped", "ended without a result", 3)).toBe(true);
    expect(store.endDeploy(lease, "d1", "done", null, 4)).toBe(false);
    expect(store.landing(TARGET, "d1")).toMatchObject({
      state: "stopped",
      detail: "ended without a result",
      endedAt: 3,
    });
    expect(store.insertMerge(lease, merge("m1"), 5)).toBe(true);
  });

  it("refuses states and shapes outside §3 at the table", () => {
    const { db } = setup(0);
    const insert = (kind: string, state: string, commit: string | null) => () =>
      db
        .prepare(
          `INSERT INTO release_landings (target_id, attempt_id, kind, state, commit_sha, started_at,
             deadline, created_at) VALUES ('t', ?, ?, ?, ?, 1, 1, 1)`,
        )
        .run(`${kind}-${state}`, kind, state, commit);
    expect(insert("deploy", "merged", G)).toThrow(/CHECK/);
    expect(insert("deploy", "paused", G)).toThrow(/CHECK/);
    expect(insert("deploy", "running", null)).toThrow(/CHECK/);
    expect(insert("merge", "sending", null)).toThrow(/CHECK/);
    expect(insert("deploy", "running", G)).not.toThrow();
  });
});

describe("conditions", () => {
  it("are added, updated and deleted, one row per key", () => {
    const { store, lease } = setup(0);
    expect(store.putCondition(lease, { kind: "build_missing", sha: M, since: 10 }, 11)).toBe(true);
    expect(store.missingSince(TARGET)).toEqual({ sha: M, since: 10 });
    store.putCondition(lease, { kind: "build_missing", sha: G, since: 20 }, 21);
    expect(store.missingSince(TARGET)).toEqual({ sha: G, since: 20 });
    store.putCondition(
      lease,
      {
        kind: "pr",
        pr: 7,
        head: H,
        since: 5,
        blockedSince: 6,
        refusals: 2,
        backoffUntil: 99,
        readAt: 30,
        detail: { open: true, draft: false, base: "main", head: H, mergeable: "blocked" },
      },
      31,
    );
    store.putCondition(lease, { kind: "unreadable", fact: "main", since: 1, count: 3 }, 31);
    expect(store.conditions(TARGET).map((row) => row.key)).toEqual([
      "build_missing",
      "pr:7",
      "unreadable",
    ]);
    expect(store.condition(TARGET, "pr:7")).toMatchObject({
      kind: "pr",
      readAt: 30,
      detail: { mergeable: "blocked" },
      updatedAt: 31,
    });
    expect(store.deleteCondition(lease, "build_missing", 40)).toBe(true);
    expect(store.missingSince(TARGET)).toBeNull();
  });

  it("the deploy retry time is read from the deploy conditions", () => {
    const { store, lease } = setup(0);
    expect(store.retryAt(TARGET)).toBeNull();
    store.putCondition(
      lease,
      { kind: "deploy_blocked", plugins: ["a"], since: 1, count: 1, retryAt: 500 },
      1,
    );
    expect(store.retryAt(TARGET)).toEqual({ at: 500, blocked: true });
    expect(store.condition(TARGET, "deploy_blocked")).toMatchObject({ plugins: ["a"] });
  });
});

describe("decisions", () => {
  it("are written only when they differ from the newest", () => {
    const { db, store, lease } = setup(0);
    const line: Line = { kind: "up_to_date", sha: M };
    expect(store.writeDecision(lease, "shadow", wait(line), 1)).toBe("written");
    expect(store.writeDecision(lease, "shadow", wait(line), 2)).toBe("unchanged");
    expect(store.writeDecision(lease, "live", wait(line), 3)).toBe("written");
    expect(store.writeDecision(lease, "live", { ...wait(line), action: { kind: "idle" } }, 4)).toBe(
      "written",
    );
    expect(store.writeDecision(lease, "live", wait(line), 5)).toBe("written");
    expect(count(db, "release_decisions")).toBe(4);
    expect(store.newestDecision(TARGET)).toMatchObject({ mode: "live", at: 5 });
  });

  it("keep line, action and retryable exactly", () => {
    const { store, lease } = setup(0);
    const retryable: Retryable = { attempt: { id: "f1", commit: G }, backoffs: [3], retryAt: true };
    const actions: Action[] = [
      { kind: "merge", pr: 7, head: H, main: M, gate: "repair" },
      { kind: "deploy", commit: G, retryOf: "f1" },
      { kind: "deploy", commit: G, retryOf: null },
    ];
    const line: Line = {
      kind: "none_mergeable",
      skipped: [{ pr: 3, reason: "backoff" }],
    };
    for (const [index, action] of actions.entries()) {
      store.writeDecision(lease, "live", { action, line, retryable }, index);
      expect(store.newestDecision(TARGET)).toEqual({
        targetId: TARGET,
        mode: "live",
        at: index,
        action,
        line,
        retryable,
      });
    }
  });

  it("a held pass copies the previous retryable", () => {
    const { store, lease } = setup(0);
    const retryable: Retryable = { attempt: { id: "f1", commit: G }, backoffs: [], retryAt: false };
    store.writeDecision(lease, "live", wait({ kind: "build_running", sha: M }, retryable), 1);
    store.writeDecision(lease, "live", wait({ kind: "held", reason: null }), 2);
    expect(store.newestDecision(TARGET)).toMatchObject({
      line: { kind: "held", reason: null },
      retryable,
    });
  });

  it("schemas describe exactly the core's types", () => {
    expectTypeOf<z.output<typeof lineSchema>>().toEqualTypeOf<Line>();
    expectTypeOf<z.output<typeof actionSchema>>().toEqualTypeOf<Action>();
    expectTypeOf<z.output<typeof retryableSchema>>().toEqualTypeOf<Retryable>();
  });
});

describe("Retry permissions", () => {
  it("Retry grants exactly the named items", () => {
    const { store, lease } = setup(0);
    const pr = (n: number) => ({
      kind: "pr" as const,
      pr: n,
      head: H,
      since: 1,
      blockedSince: null,
      refusals: 3,
      backoffUntil: 1_000,
      readAt: 1,
      detail: null,
    });
    store.putCondition(lease, pr(3), 1);
    store.putCondition(lease, pr(4), 1);
    store.putCondition(
      lease,
      { kind: "deploy_not_run", reason: "busy", since: 1, count: 1, retryAt: 900 },
      1,
    );
    store.grantRetry(
      TARGET,
      { attempt: { id: "f1", commit: G }, backoffs: [3], retryAt: false },
      5,
    );
    expect(store.permissions(TARGET)).toEqual([
      { targetId: TARGET, attemptId: "f1", commit: G, at: 5 },
    ]);
    expect(store.condition(TARGET, "pr:3")).toMatchObject({ refusals: 0, backoffUntil: null });
    expect(store.condition(TARGET, "pr:4")).toMatchObject({ refusals: 3, backoffUntil: 1_000 });
    expect(store.retryAt(TARGET)).toEqual({ at: 900, blocked: false });
    store.grantRetry(TARGET, { attempt: null, backoffs: [], retryAt: true }, 6);
    expect(store.retryAt(TARGET)).toBeNull();
    expect(store.condition(TARGET, "deploy_not_run")).toMatchObject({ reason: "busy" });
  });

  it("are dropped when the record no longer holds the attempt", () => {
    const { store, lease } = setup(0);
    store.grantRetry(TARGET, { attempt: { id: "f1", commit: G }, backoffs: [], retryAt: false }, 1);
    store.grantRetry(TARGET, { attempt: { id: "f2", commit: M }, backoffs: [], retryAt: false }, 1);
    expect(store.dropRetries(lease, new Set(["f2"]), 2)).toBe(1);
    expect(store.permissions(TARGET).map((row) => row.attemptId)).toEqual(["f2"]);
  });
});

describe("reported facts", () => {
  const message = (pr: number) => ({
    serverId: "linux",
    threadId: `thr_${pr}`,
    repo: "o/r",
    pr,
    headSha: H,
    kind: "failed" as const,
    text: `told ${pr}`,
  });

  it("a fact is reported once, with its messages and incidents", () => {
    const { db, store, lease } = setup(0);
    const input = {
      fact: { kind: "attempt" as const, id: "a1" },
      messages: [message(7), message(8)],
      incidents: [{ key: "attempt:a1", kind: "attempt" as const, detail: "prepare" }],
    };
    expect(store.report(lease, input, 1)).toBe("reported");
    expect(store.report(lease, input, 2)).toBe("already");
    expect(store.reportedAttempts(TARGET)).toEqual(new Set(["a1"]));
    expect(
      db
        .prepare("SELECT message_id, attempt_id, pr, kind, state FROM release_messages ORDER BY pr")
        .all(),
    ).toEqual([
      { message_id: "gh:a1:7", attempt_id: "a1", pr: 7, kind: "failed", state: "pending" },
      { message_id: "gh:a1:8", attempt_id: "a1", pr: 8, kind: "failed", state: "pending" },
    ]);
    expect(store.incidents(TARGET)).toMatchObject([{ key: "attempt:a1", at: 1 }]);
  });

  it("a failed write leaves the fact unreported and nothing sent", () => {
    const { db, store, lease } = setup(0);
    db.exec(`CREATE TRIGGER fail BEFORE INSERT ON release_incidents BEGIN
      SELECT RAISE(ABORT, 'refused'); END`);
    expect(() =>
      store.report(
        lease,
        {
          fact: { kind: "blocked", pr: 7, head: H },
          messages: [message(7)],
          incidents: [{ key: "k", kind: "blocked", detail: null }],
        },
        1,
      ),
    ).toThrow(/refused/);
    expect(store.isReported(TARGET, { kind: "blocked", pr: 7, head: H })).toBe(false);
    expect(count(db, "release_messages")).toBe(0);
  });

  it("first pass reports nothing old: ended attempts are marked once, without messages", () => {
    const { db, store, lease } = setup(0);
    expect(store.isBootstrapped(TARGET)).toBe(false);
    expect(store.bootstrap(lease, ["a1", "a2"], 1)).toBe(true);
    expect(store.isBootstrapped(TARGET)).toBe(true);
    expect(store.bootstrap(lease, ["a3"], 2)).toBe(false);
    expect(store.reportedAttempts(TARGET)).toEqual(new Set(["a1", "a2"]));
    expect(count(db, "release_messages")).toBe(0);
  });

  it("fact namespaces do not collide", () => {
    const { store, lease } = setup(0);
    store.report(
      lease,
      { fact: { kind: "attempt", id: "bootstrap" }, messages: [], incidents: [] },
      1,
    );
    expect(store.isBootstrapped(TARGET)).toBe(false);
    expect(store.isReported(TARGET, { kind: "build", sha: M, verdict: "missing" })).toBe(false);
  });
});

describe("incidents", () => {
  it("are appended once per key and read in order", () => {
    const { store, lease } = setup(0);
    expect(
      store.appendIncidents(
        lease,
        [
          { key: "off_main:1", kind: "condition", detail: "x" },
          { key: "hold:2", kind: "hold", detail: null },
        ],
        5,
      ),
    ).toBe(2);
    expect(
      store.appendIncidents(lease, [{ key: "off_main:1", kind: "condition", detail: "y" }], 6),
    ).toBe(0);
    expect(store.incidents(TARGET).map((row) => [row.key, row.detail, row.at])).toEqual([
      ["off_main:1", "x", 5],
      ["hold:2", null, 5],
    ]);
  });
});

describe("prune", () => {
  it("drops ended landings after 30 days and never the live one", () => {
    const { store, lease, db } = setup(0);
    store.insertMerge(lease, merge("m1"), 1);
    store.endMerge(lease, "m1", { state: "not_merged" }, 2);
    store.insertMerge(lease, merge("m2"), 3);
    const late = 2 + KEEP_MS + 1;
    const next = must(store.takeLease(TARGET, "next", late));
    expect(store.prune(next, null, late)).toMatchObject({ landings: 1 });
    expect(store.landing(TARGET, "m1")).toBeNull();
    expect(store.liveLanding(TARGET)).toMatchObject({ attemptId: "m2" });
    expect(count(db, "release_landings")).toBe(1);
  });

  it("keeps the newest decision per target", () => {
    const { store, lease, db } = setup(0);
    store.writeDecision(lease, "live", wait({ kind: "record_unknown" }), 1);
    store.writeDecision(lease, "live", wait({ kind: "up_to_date", sha: M }), 2);
    const late = KEEP_MS + 100;
    const next = must(store.takeLease(TARGET, "next", late));
    expect(store.prune(next, null, late)).toMatchObject({ decisions: 1 });
    expect(count(db, "release_decisions")).toBe(1);
    expect(store.newestDecision(TARGET)).toMatchObject({ at: 2 });
  });

  it("drops facts by age or by the record, and keeps the bootstrap mark", () => {
    const { store, lease } = setup(0);
    store.bootstrap(lease, ["a1", "a2"], 1);
    store.report(
      lease,
      { fact: { kind: "build", sha: M, verdict: "red" }, messages: [], incidents: [] },
      1,
    );
    store.report(
      lease,
      { fact: { kind: "blocked", pr: 7, head: H }, messages: [], incidents: [] },
      5,
    );
    const late = 2 + KEEP_MS;
    const next = must(store.takeLease(TARGET, "next", late));
    expect(store.prune(next, null, late)).toMatchObject({ reported: 1 });
    expect(store.reportedAttempts(TARGET)).toEqual(new Set(["a1", "a2"]));
    expect(store.isReported(TARGET, { kind: "blocked", pr: 7, head: H })).toBe(true);
    expect(store.prune(next, new Set(["a2"]), late)).toMatchObject({ reported: 1 });
    expect(store.reportedAttempts(TARGET)).toEqual(new Set(["a2"]));
    expect(store.isBootstrapped(TARGET)).toBe(true);
  });

  it("keeps the newest incident per key, drops permissions the record lost, keeps conditions", () => {
    const { store, lease, db } = setup(0);
    db.prepare(
      `INSERT INTO release_incidents (target_id, key, kind, detail, at) VALUES
         ('gh', 'k', 'condition', NULL, 1), ('gh', 'k', 'condition', NULL, 2),
         ('gh', 'j', 'condition', NULL, 3)`,
    ).run();
    store.grantRetry(TARGET, { attempt: { id: "f1", commit: G }, backoffs: [], retryAt: false }, 1);
    store.putCondition(lease, { kind: "mismatch", sha: M, since: 1, count: 1 }, 1);
    const late = 3 + KEEP_MS + 1;
    const next = must(store.takeLease(TARGET, "next", late));
    expect(store.prune(next, new Set(), late)).toEqual({
      landings: 0,
      decisions: 0,
      reported: 0,
      incidents: 1,
      retries: 1,
    });
    expect(store.incidents(TARGET).map((row) => [row.key, row.at])).toEqual([
      ["k", 2],
      ["j", 3],
    ]);
    expect(count(db, "release_conditions")).toBe(1);
  });
});

describe("used repositories", () => {
  it("come from every table that stores a repository, legacy runs without one left out", () => {
    const { db, store, releases } = setup(0);
    releases.insertRun(
      { targetId: "app", attemptId: "r1", baseSha: M, heads: [], mode: "live", repo: "o/app" },
      1,
    );
    releases.insertRun(
      { targetId: "legacy", attemptId: "r2", baseSha: M, heads: [], mode: "live" },
      1,
    );
    db.prepare(
      `INSERT INTO release_landings (target_id, attempt_id, kind, state, repo, pr, head, base, deadline, created_at)
       VALUES ('gh', 'm1', 'merge', 'sending', 'o/gh', 1, 'h', 'b', 0, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO release_reviews (attempt_id, target_id, repo, pr, head_sha, attempt, model_index,
         repo_path, state, created_at, updated_at)
       VALUES ('v1', 'gh', 'o/old', 1, 'h', 1, 0, '/repo', 'done', 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO release_incident_tasks (target_id, repo, stop_key, cause, detail, state, created_at, updated_at)
       VALUES ('inc', 'o/inc', 'k', 'hold', 'd', 'queued', 1, 1)`,
    ).run();
    db.prepare(
      `INSERT INTO release_owed (target_id, fact_key, repo, pr, kind, text, created_at)
       VALUES ('owed', 'f', 'o/owed', 1, 'k', 't', 1)`,
    ).run();
    expect(store.usedRepos()).toEqual(
      new Map([
        ["app", new Set(["o/app"])],
        ["gh", new Set(["o/gh", "o/old"])],
        ["inc", new Set(["o/inc"])],
        ["owed", new Set(["o/owed"])],
      ]),
    );
  });
});

describe("deploy repositories", () => {
  it("keep the repository a target deployed for while its deploys are kept", () => {
    const { store, lease } = setup(0);
    expect(
      store.insertDeploy(lease, { attemptId: "d1", commit: G, retryOf: null, repo: REPO }, 1),
    ).toBe(true);
    expect(store.endDeploy(lease, "d1", "failed", "install failed", 2)).toBe(true);
    expect(store.usedRepos()).toEqual(new Map([[TARGET, new Set([REPO])]]));
    const late = 2 + KEEP_MS + 1;
    const next = must(store.takeLease(TARGET, "next", late));
    expect(store.prune(next, null, late)).toMatchObject({ landings: 1 });
    expect(store.usedRepos()).toEqual(new Map());
  });

  it("are given to deploys kept from before deploys recorded them when this version starts", () => {
    const db = new Database(":memory:");
    for (const statement of MIGRATIONS.slice(0, -1)) db.exec(statement);
    const deploy = db.prepare(
      `INSERT INTO release_landings (target_id, attempt_id, kind, state, commit_sha, started_at,
         deadline, created_at, ended_at)
       VALUES (?, 'd1', 'deploy', 'not_run', ?, 1, 1, 1, 2)`,
    );
    for (const id of ["app", "merged", "gone"]) deploy.run(id, G);
    db.prepare(
      `INSERT INTO release_landings (target_id, attempt_id, kind, state, repo, pr, head, base,
         deadline, created_at, ended_at)
       VALUES ('merged', 'm1', 'merge', 'not_merged', 'old/m', 7, ?, ?, 1, 1, 2)`,
    ).run(H, M);
    db.exec(must(MIGRATIONS.at(-1)));
    const store = new LandingStore(db);
    const configured = [
      { id: "app", repo: "old/app" },
      { id: "merged", repo: "new/m" },
    ];
    expect(store.bindDeploys(configured)).toBe(true);
    const bound = new Map([
      ["app", new Set(["old/app"])],
      ["merged", new Set(["old/m"])],
    ]);
    expect(store.usedRepos()).toEqual(bound);
    // Bound once: a later move of the id is refused, not bound again.
    expect(store.bindDeploys([{ id: "app", repo: "new/app" }])).toBe(false);
    expect(store.usedRepos()).toEqual(bound);
    expect(repoChanged({ id: "app", repo: "new/app" }, store.usedRepos())).toBe(true);
  });
});

describe("used landings", () => {
  it("come from push runs, landings and decisions", () => {
    const { store, lease, releases } = setup(0);
    releases.insertRun(
      { targetId: "push-id", attemptId: "r1", baseSha: M, heads: [], mode: "live" },
      1,
    );
    store.writeDecision(lease, "shadow", wait({ kind: "record_unknown" }), 1);
    const other = must(store.takeLease("gh2", "t2", 0));
    store.insertDeploy(other, { attemptId: "d1", commit: G, retryOf: null, repo: REPO }, 1);
    expect(store.usedLandings()).toEqual(
      new Map([
        ["push-id", new Set(["push"])],
        [TARGET, new Set(["github"])],
        ["gh2", new Set(["github"])],
      ]),
    );
  });
});
