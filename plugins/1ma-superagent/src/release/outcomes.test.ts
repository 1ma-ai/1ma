import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { MIGRATIONS } from "../schema.js";
import type { Target } from "./contract.js";
import { releaseOutcomes } from "./outcomes.js";
import { ReleaseStore } from "./store.js";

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
  ) =>
    db
      .prepare(
        `INSERT INTO release_landings (target_id, attempt_id, kind, state, repo, pr, head, base,
           merge_sha, parent_sha, deadline, created_at, ended_at)
         VALUES (?, ?, 'merge', ?, 'a/b', ?, 'h', 'b', ?, ?, 0, ?, ?)`,
      )
      .run(target, attempt, state, pr, sha, sha === null ? null : "p", at - 1, at);
  const deploy = (
    attempt: string,
    commit: string,
    state: string,
    at: number,
    detail: string | null = null,
  ) =>
    db
      .prepare(
        `INSERT INTO release_landings (target_id, attempt_id, kind, state, commit_sha, started_at,
           deadline, detail, created_at, ended_at)
         VALUES ('gh', ?, 'deploy', ?, ?, ?, 0, ?, ?, ?)`,
      )
      .run(attempt, state, commit, at - 1, detail, at - 1, at);
  const review = (
    attempt: string,
    pr: number,
    head: string,
    n: number,
    state: string,
    blockers: number,
    at: number,
  ) =>
    db
      .prepare(
        `INSERT INTO release_reviews (attempt_id, target_id, repo, pr, head_sha, attempt, model_index,
           repo_path, state, blockers_json, created_at, updated_at)
         VALUES (?, 'gh', 'a/b', ?, ?, ?, 0, '/repo', ?, ?, ?, ?)`,
      )
      .run(attempt, pr, head, n, state, JSON.stringify(Array(blockers).fill("b")), at, at);
  return { db, merge, deploy, review, store: new ReleaseStore(db) };
}

describe("release outcomes", () => {
  it("counts a GitHub target's week and names each failed deploy with its PRs and what fixed it", () => {
    const f = fixture();
    f.merge("gh", "m1", 5, "merged", X, IN);
    f.merge("gh", "m2", 6, "not_merged", null, IN);
    f.merge("gh", "m0", 4, "merged", Z, BEFORE);
    f.merge("other", "m9", 9, "merged", X, IN);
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

  it("counts a push target's runs and names its failed runs with their PRs", () => {
    const f = fixture();
    const run = (attempt: string, at: number, outcome: string, pr: number) => {
      f.store.insertRun(
        {
          targetId: "app",
          attemptId: attempt,
          baseSha: X,
          heads: [{ pr, sha: Y, merge: "pending" }],
          mode: "live",
          repo: "a/b",
        },
        at,
      );
      f.db
        .prepare(
          "UPDATE release_runs SET step = 'done', outcome = ?, detail = 'why' WHERE attempt_id = ?",
        )
        .run(outcome, attempt);
    };
    run("r0", BEFORE, "red", 1);
    run("r1", IN, "released", 2);
    run("r2", IN + 1, "reverted", 3);
    const out = releaseOutcomes(f.db, push, FROM, TO);
    expect(out).toMatchObject({
      runs: { released: 1, reverted: 1 },
      failedRuns: [{ outcome: "reverted", detail: "why", prs: [3] }],
    });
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
       VALUES ('gh', 'a/b', ?, 'hold', 'd', 'closed', ?, ?, ?, ?)`,
    );
    task.run("hold:1", "repaired", "fixed the lockfile", IN - 2 * HOUR, IN);
    task.run("hold:2", "unresolved", null, IN, IN + HOUR);
    task.run("hold:0", "repaired", "old", BEFORE - HOUR, BEFORE);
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

  it("counts review attempts, heads reviewed again and heads with blockers", () => {
    const f = fixture();
    f.review("v1", 5, "h1", 1, "done", 2, IN);
    f.review("v2", 5, "h1", 2, "done", 0, IN + 1);
    f.review("v3", 6, "h2", 1, "failed", 0, IN);
    f.review("v0", 7, "h3", 1, "done", 4, BEFORE);
    expect(releaseOutcomes(f.db, github, FROM, TO).reviews).toEqual({
      attempts: { done: 2, failed: 1 },
      heads: 2,
      reviewedAgain: 1,
      withBlockers: [{ pr: 5, head: "h1", blockers: 2 }],
    });
  });

  it("keeps at most ten cases in each list", () => {
    const f = fixture();
    for (let i = 0; i < 12; i++) f.deploy(`d${i}`, X, "failed", IN + i);
    const out = releaseOutcomes(f.db, github, FROM, TO);
    expect(out.deploys).toEqual({ failed: 12 });
    expect(out.failedDeploys).toHaveLength(10);
  });
});
