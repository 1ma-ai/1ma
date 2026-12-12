import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { strings } from "../../strings.js";
import { MIGRATIONS } from "../schema.js";
import { releaseOutcomes as outcomesTool } from "./agent-tools.js";
import type { Target } from "./contract.js";
import { OUTCOME_DAYS, releaseOutcomes } from "./outcomes.js";
import { KEEP_MS, ReleaseStore } from "./store.js";

const HOUR = 3_600_000;
const TO = 1_000 * HOUR;
const FROM = TO - 168 * HOUR;
const IN = TO - 10 * HOUR;
const BEFORE = FROM - HOUR;
const X = "x".repeat(40);
const Y = "y".repeat(40);
const Z = "z".repeat(40);

const github = {
  id: "gh",
  repo: "a/b",
  repoPath: "/repo",
  mode: "live",
  landing: "github",
} as Target;
const push = { ...github, id: "app", landing: "push" } as Target;

function fixture() {
  const db = new Database(":memory:");
  MIGRATIONS.forEach((sql) => db.exec(sql));
  const merge = (
    target: string,
    attempt: string,
    pr: number,
    state: string,
    sha: string | null,
    at: number,
    repo = "a/b",
  ) =>
    db
      .prepare(
        `INSERT INTO release_landings (target_id, attempt_id, kind, state, repo, pr, head, base,
           merge_sha, parent_sha, deadline, created_at, ended_at)
         VALUES (?, ?, 'merge', ?, ?, ?, 'h', 'b', ?, ?, 0, ?, ?)`,
      )
      .run(target, attempt, state, repo, pr, sha, sha === null ? null : "p", at - 1, at);
  const deploy = (
    attempt: string,
    commit: string,
    state: string,
    at: number,
    detail: string | null = null,
    repo: string | null = "a/b",
  ) =>
    db
      .prepare(
        `INSERT INTO release_landings (target_id, attempt_id, kind, state, commit_sha, started_at,
           deadline, detail, created_at, ended_at, deploy_repo)
         VALUES ('gh', ?, 'deploy', ?, ?, ?, 0, ?, ?, ?, ?)`,
      )
      .run(attempt, state, commit, at - 1, detail, at - 1, at, repo);
  const review = (
    attempt: string,
    pr: number,
    head: string,
    n: number,
    state: string,
    blockers: number,
    created: number,
    updated = created,
    repo = "a/b",
  ) =>
    db
      .prepare(
        `INSERT INTO release_reviews (attempt_id, target_id, repo, pr, head_sha, attempt, model_index,
           repo_path, state, blockers_json, created_at, updated_at)
         VALUES (?, 'gh', ?, ?, ?, ?, 0, '/repo', ?, ?, ?, ?)`,
      )
      .run(
        attempt,
        repo,
        pr,
        head,
        n,
        state,
        JSON.stringify(Array(blockers).fill("b")),
        created,
        updated,
      );
  return { db, merge, deploy, review, store: new ReleaseStore(db) };
}

describe("release outcomes", () => {
  it("counts a GitHub target's week and names each failed deploy with its PRs and what fixed it", () => {
    const f = fixture();
    f.merge("gh", "m1", 5, "merged", X, IN);
    f.merge("gh", "m2", 6, "not_merged", null, IN);
    f.merge("gh", "m0", 4, "merged", Z, BEFORE);
    f.merge("other", "m9", 9, "merged", X, IN);
    f.merge("gh", "m8", 8, "merged", X, IN, "old/app");
    f.deploy("d0", Z, "done", BEFORE);
    f.deploy("d1", X, "failed", IN, "install failed ".repeat(30));
    f.deploy("d2", Y, "done", IN + 2 * HOUR);
    const out = releaseOutcomes(f.db, github, FROM, TO);
    expect(out).toMatchObject({
      target: "gh",
      merges: { merged: 1, not_merged: 1 },
      deploys: { failed: 1, done: 1 },
      failedDeploys: [
        {
          commit: X,
          outcome: "failed",
          prs: [5],
          prCount: 1,
          nextDone: { commit: Y, sameCommit: false, hoursLater: 2 },
        },
      ],
    });
    expect(out).not.toHaveProperty("runs");
    expect(out.failedDeploys?.[0]?.detail).toHaveLength(200);
  });

  it("says a retry fixed a failed deploy when the next good deploy has the same commit", () => {
    const f = fixture();
    f.deploy("d1", X, "failed", IN);
    f.deploy("d2", X, "done", IN + HOUR);
    expect(releaseOutcomes(f.db, github, FROM, TO).failedDeploys?.[0]?.nextDone).toEqual({
      commit: X,
      sameCommit: true,
      hoursLater: 1,
    });
  });

  it("leaves out deploys of another repository and those written before deploys stored one", () => {
    const f = fixture();
    f.deploy("d0", X, "not_run", IN - 2 * HOUR, "old repo deploy detail", null);
    f.deploy("d1", X, "failed", IN - HOUR, "other repo deploy detail", "old/app");
    f.deploy("d2", X, "done", IN - HOUR / 2, null, "old/app");
    f.deploy("d3", Y, "failed", IN, "own deploy detail");
    f.deploy("d4", Y, "done", IN + HOUR, null, null);
    f.deploy("d5", Z, "done", IN + 3 * HOUR);
    const out = releaseOutcomes(f.db, github, FROM, TO);
    expect(out.deploys).toEqual({ failed: 1, done: 1 });
    expect(out.failedDeploys).toEqual([
      expect.objectContaining({
        detail: "own deploy detail",
        nextDone: { commit: Z, sameCommit: false, hoursLater: 3 },
      }),
    ]);
    expect(JSON.stringify(out)).not.toMatch(/old repo|other repo/);
  });

  it("counts a push target's runs where they finished and names every run that did not release", () => {
    const f = fixture();
    const run = (
      attempt: string,
      started: number,
      finished: number,
      step: string,
      outcome: string,
      prs: readonly number[],
      repo: string | null = "a/b",
    ) => {
      f.store.insertRun(
        {
          targetId: "app",
          attemptId: attempt,
          baseSha: X,
          heads: prs.map((pr) => ({ pr, sha: Y, merge: "pending" as const })),
          mode: "live",
          ...(repo === null ? {} : { repo }),
        },
        started,
      );
      f.db
        .prepare(
          "UPDATE release_runs SET step = ?, outcome = ?, detail = 'why', updated_at = ? WHERE attempt_id = ?",
        )
        .run(step, outcome, finished, attempt);
    };
    const many = Array.from({ length: 11 }, (_, i) => 20 + i);
    run("r0", BEFORE - HOUR, BEFORE, "done", "red", [1]);
    run("r1", BEFORE, IN, "done", "red", [2]);
    run("r2", IN, IN + 1, "done", "released", [3]);
    run("r3", IN + 1, IN + 2, "done", "reverted", many);
    run("r4", IN + 2, IN + 3, "failed", "nothing", [4]);
    run("r5", IN + 3, IN + 4, "done", "shadow", [5]);
    run("r6", IN + 4, IN + 5, "done", "red", [6], "old/app");
    run("r7", IN + 5, IN + 6, "done", "red", [7], null);
    const out = releaseOutcomes(f.db, push, FROM, TO);
    expect(out).toMatchObject({
      runs: { red: 1, released: 1, reverted: 1, nothing: 1, shadow: 1 },
      failedRuns: [
        { step: "failed", outcome: "nothing", prs: [4], prCount: 1 },
        { step: "done", outcome: "reverted", prs: many.slice(0, 10), prCount: 11 },
        { step: "done", outcome: "red", detail: "why", prs: [2], prCount: 1 },
      ],
    });
    expect(out.failedRuns).toHaveLength(3);
    expect(out).not.toHaveProperty("merges");
  });

  it("counts stops, commands that took effect, open holds and incident task results", () => {
    const f = fixture();
    const journal = f.db.prepare(
      "INSERT INTO release_incidents (target_id, key, kind, detail, at) VALUES ('gh', ?, ?, 'd', ?)",
    );
    journal.run("stop:a", "hold", IN);
    journal.run("mismatch:1", "condition", IN);
    journal.run("stop:old", "hold", BEFORE);
    f.store.journal("gh", "person:panel", "stop", "done", IN);
    f.store.journal("gh", "coworker:thr_c", "continue", "done", IN);
    f.store.journal("gh", "coworker:thr_c", "retry", "not_allowed", IN);
    f.store.addHold("gh", "plugin", "deploy failed", "plugin", TO - 3 * HOUR);
    const task = f.db.prepare(
      `INSERT INTO release_incident_tasks (target_id, repo, stop_key, cause, detail, state, outcome,
         summary, created_at, updated_at)
       VALUES ('gh', ?, ?, 'hold', 'd', 'closed', ?, ?, ?, ?)`,
    );
    task.run("a/b", "hold:1", "repaired", "fixed the lockfile", IN - 2 * HOUR, IN);
    task.run("a/b", "hold:2", "unresolved", null, IN, IN + HOUR);
    task.run("a/b", "hold:0", "repaired", "old", BEFORE - HOUR, BEFORE);
    task.run("old/app", "hold:9", "repaired", "another repository", IN, IN + 2 * HOUR);
    const out = releaseOutcomes(f.db, github, FROM, TO);
    expect(out.stops).toEqual({
      journaled: { hold: 1, condition: 1 },
      commands: { "person stop": 1, "coworker continue": 1 },
      openHolds: [{ cause: "plugin", reason: "deploy failed", hours: 3 }],
    });
    expect(out.incidentTasks).toEqual({
      outcomes: { repaired: 1, unresolved: 1 },
      newest: [
        { cause: "hold", outcome: "unresolved", hours: 1, summary: null },
        { cause: "hold", outcome: "repaired", hours: 2, summary: "fixed the lockfile" },
      ],
    });
  });

  it("counts review attempts where they started and verdicts with blockers where they came back", () => {
    const f = fixture();
    f.review("v1", 5, "h1", 1, "done", 2, IN);
    f.review("v2", 5, "h1", 2, "done", 0, IN + 1);
    f.review("v3", 6, "h2", 1, "failed", 0, IN);
    f.review("v0", 7, "h3", 1, "done", 4, BEFORE - HOUR, BEFORE);
    f.review("v4", 8, "h4", 1, "done", 3, BEFORE, IN + 2);
    f.review("v5", 9, "h5", 2, "waiting_models", 1, IN + 3);
    f.review("v6", 10, "h6", 1, "done", 5, IN, IN, "old/app");
    expect(releaseOutcomes(f.db, github, FROM, TO).reviews).toEqual({
      attempts: { done: 2, failed: 1, waiting_models: 1 },
      heads: 3,
      reviewedAgain: 2,
      withBlockers: [
        { pr: 8, head: "h4", blockers: 3 },
        { pr: 5, head: "h1", blockers: 2 },
      ],
    });
  });

  it("keeps at most ten cases in each list", () => {
    const f = fixture();
    for (let i = 0; i < 12; i++) f.deploy(`d${i}`, X, "failed", IN + i);
    const out = releaseOutcomes(f.db, github, FROM, TO);
    expect(out.deploys).toEqual({ failed: 12 });
    expect(out.failedDeploys).toHaveLength(10);
  });

  it("reads no further back than finished landings are kept", () => {
    expect(OUTCOME_DAYS.max * 24 * HOUR).toBeLessThan(KEEP_MS);
  });

  it("gives the outcomes only to a coworker task", async () => {
    const agentOutcomes = vi.fn(() => null);
    const deps = {
      control: () => true,
      actor: async () => ({
        kind: "incident" as const,
        thread: "thr_i",
        stopKey: "k",
        repo: "a/b",
      }),
      releases: { act: vi.fn(), agentStatus: vi.fn(), agentOutcomes },
      incidents: { finish: vi.fn() },
    };
    const call = { threadId: "thr_i", projectId: "p", signal: new AbortController().signal };
    expect(await outcomesTool(deps, call, {})).toEqual({
      isError: true,
      content: [{ type: "text", text: strings.notCoworker }],
    });
    expect(agentOutcomes).not.toHaveBeenCalled();
  });
});
