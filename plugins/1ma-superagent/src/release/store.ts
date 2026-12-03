import type Database from "better-sqlite3";
import { z } from "zod";
import { RELEASE_MODES } from "./contract.js";

export type ReleaseMode = (typeof RELEASE_MODES)[number];
export const TAIL_LIMIT = 4000;

export const RUN_STEPS = [
  "preparing",
  "verifying",
  "pushing",
  "deploying",
  "checking_deploy",
  "reverting",
  "done",
  "failed",
  "stopped",
] as const;
export type RunStep = (typeof RUN_STEPS)[number];

export const RUN_OUTCOMES = [
  "released",
  "nothing",
  "red",
  "conflict_only",
  "reverted",
  "stopped_unknown",
  "shadow",
  "unverified",
] as const;
export type RunOutcome = (typeof RUN_OUTCOMES)[number];

const sha = z.string().regex(/^[0-9a-f]{40,64}$/);

export const runHeadSchema = z
  .object({
    pr: z.number().int().positive(),
    sha,
    merge: z.enum(["pending", "merged", "conflict"]),
  })
  .strict();
export type RunHead = z.infer<typeof runHeadSchema>;

export const intentSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("push"), old: sha, new: sha }).strict(),
  z.object({ action: z.literal("deploy"), sha }).strict(),
  z.object({ action: z.literal("deployed"), sha }).strict(),
  z.object({ action: z.literal("revert"), old: sha, new: sha }).strict(),
]);
export type Intent = z.infer<typeof intentSchema>;

export interface RunRow {
  targetId: string;
  mode: ReleaseMode;
  attemptId: string;
  baseSha: string;
  heads: RunHead[];
  candidateSha: string | null;
  worktree: string | null;
  publishedShaBefore: string;
  step: RunStep;
  intent: Intent | null;
  verifyRetries: number;
  stepStartedAt: number;
  outcome: RunOutcome | null;
  detail: string | null;
  tail: string | null;
  retriedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface RunPatch {
  step?: RunStep;
  heads?: RunHead[];
  candidateSha?: string;
  worktree?: string;
  intent?: Intent | null;
  verifyRetries?: number;
  stepStartedAt?: number;
  outcome?: RunOutcome;
  detail?: string | null;
  tail?: string | null;
}

interface RawRun {
  target_id: string;
  mode: string;
  attempt_id: string;
  base_sha: string;
  heads_json: string;
  candidate_sha: string | null;
  worktree: string | null;
  published_sha_before: string;
  step: string;
  intent_json: string | null;
  verify_retries: number;
  step_started_at: number;
  outcome: string | null;
  detail: string | null;
  tail: string | null;
  retried_at: number | null;
  created_at: number;
  updated_at: number;
}

const TERMINAL = `('done', 'failed', 'stopped')`;
const FINISHED = `('done', 'failed')`;

function headKey(heads: readonly { pr: number; sha: string }[]): string {
  return JSON.stringify(
    heads.map(({ pr, sha }) => [pr, sha]).toSorted((a, b) => Number(a[0]) - Number(b[0])),
  );
}

function toRun(raw: RawRun): RunRow {
  return {
    targetId: raw.target_id,
    mode: z.enum(RELEASE_MODES).parse(raw.mode),
    attemptId: raw.attempt_id,
    baseSha: raw.base_sha,
    heads: z.array(runHeadSchema).parse(JSON.parse(raw.heads_json)),
    candidateSha: raw.candidate_sha,
    worktree: raw.worktree,
    publishedShaBefore: raw.published_sha_before,
    step: z.enum(RUN_STEPS).parse(raw.step),
    intent: raw.intent_json === null ? null : intentSchema.parse(JSON.parse(raw.intent_json)),
    verifyRetries: raw.verify_retries,
    stepStartedAt: raw.step_started_at,
    outcome: raw.outcome === null ? null : z.enum(RUN_OUTCOMES).parse(raw.outcome),
    detail: raw.detail,
    tail: raw.tail,
    retriedAt: raw.retried_at,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
  };
}

export class ReleaseStore {
  constructor(private readonly db: Database.Database) {}

  liveRun(targetId: string): RunRow | null {
    const raw = this.db
      .prepare(`SELECT * FROM release_runs WHERE target_id = ? AND step NOT IN ${TERMINAL}`)
      .get(targetId) as RawRun | undefined;
    return raw ? toRun(raw) : null;
  }

  getRun(targetId: string, attemptId: string): RunRow | null {
    const raw = this.db
      .prepare(`SELECT * FROM release_runs WHERE target_id = ? AND attempt_id = ?`)
      .get(targetId, attemptId) as RawRun | undefined;
    return raw ? toRun(raw) : null;
  }

  isHeld(targetId: string): boolean {
    const row = this.db
      .prepare(`SELECT held FROM release_hold WHERE target_id = ?`)
      .get(targetId) as { held: number } | undefined;
    return row?.held === 1;
  }

  setHold(targetId: string, held: boolean, reason: string | null, now: number): void {
    this.db
      .prepare(
        `INSERT INTO release_hold (target_id, held, reason, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (target_id) DO UPDATE SET held = excluded.held, reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(targetId, held ? 1 : 0, reason, now);
  }

  lastFinished(targetId: string): RunRow | null {
    const raw = this.db
      .prepare(
        `SELECT * FROM release_runs WHERE target_id = ? AND step IN ${FINISHED}
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(targetId) as RawRun | undefined;
    return raw ? toRun(raw) : null;
  }

  lastReleased(targetId: string): RunRow | null {
    const raw = this.db
      .prepare(
        `SELECT * FROM release_runs WHERE target_id = ? AND outcome = 'released'
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(targetId) as RawRun | undefined;
    return raw ? toRun(raw) : null;
  }

  unchanged(
    targetId: string,
    mode: ReleaseMode,
    baseSha: string,
    heads: readonly { pr: number; sha: string }[],
  ): boolean {
    const key = headKey(heads);
    return this.db
      .prepare<[string, string, string], { heads_json: string }>(
        `SELECT heads_json FROM release_runs WHERE target_id = ? AND mode = ? AND base_sha = ?
           AND retried_at IS NULL AND step IN ${FINISHED}`,
      )
      .all(targetId, mode, baseSha)
      .some((run) => headKey(z.array(runHeadSchema).parse(JSON.parse(run.heads_json))) === key);
  }

  splitHeads(targetId: string, mode: ReleaseMode): RunHead[] {
    const raw = this.db
      .prepare(
        `SELECT * FROM release_runs WHERE target_id = ? AND mode = ? AND step IN ${FINISHED}
           AND (SELECT COUNT(*) FROM json_each(heads_json) j
             WHERE json_extract(j.value, '$.merge') = 'merged') > 1
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(targetId, mode) as RawRun | undefined;
    const batch = raw ? toRun(raw) : null;
    if (batch?.outcome !== "red" || batch.retriedAt !== null) return [];
    return batch.heads.filter((head) => head.merge === "merged");
  }

  retryRun(targetId: string, attemptId: string, now: number): boolean {
    return this.db.transaction(() => {
      const retried = this.db
        .prepare(
          `UPDATE release_runs SET retried_at = ? WHERE target_id = ? AND attempt_id = ?
             AND retried_at IS NULL AND step IN ${FINISHED}`,
        )
        .run(now, targetId, attemptId).changes;
      if (retried !== 1) return false;
      this.db
        .prepare(
          `UPDATE release_runs SET retried_at = ? WHERE target_id = ?
             AND retried_at IS NULL AND step IN ${FINISHED}`,
        )
        .run(now, targetId);
      return true;
    })();
  }

  unreported(): RunRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM release_runs WHERE reported = 0 AND step IN ${FINISHED} ORDER BY created_at`,
        )
        .all() as RawRun[]
    ).map(toRun);
  }

  markReported(run: RunRow): void {
    this.db
      .prepare(`UPDATE release_runs SET reported = 1 WHERE target_id = ? AND attempt_id = ?`)
      .run(run.targetId, run.attemptId);
  }

  uncleaned(): RunRow[] {
    return (
      this.db
        .prepare(
          `SELECT * FROM release_runs WHERE cleaned = 0 AND reported = 1 AND step IN ${FINISHED}
           ORDER BY created_at`,
        )
        .all() as RawRun[]
    ).map(toRun);
  }

  markCleaned(run: RunRow): void {
    this.db
      .prepare(`UPDATE release_runs SET cleaned = 1 WHERE target_id = ? AND attempt_id = ?`)
      .run(run.targetId, run.attemptId);
  }

  holdReason(targetId: string): string | null {
    const row = this.db
      .prepare(`SELECT reason FROM release_hold WHERE target_id = ? AND held = 1`)
      .get(targetId) as { reason: string | null } | undefined;
    return row?.reason ?? null;
  }

  insertRun(
    run: {
      targetId: string;
      attemptId: string;
      baseSha: string;
      heads: RunHead[];
      mode: ReleaseMode;
    },
    now: number,
  ): boolean {
    try {
      const result = this.db
        .prepare(
          `INSERT INTO release_runs (target_id, attempt_id, base_sha, heads_json,
             published_sha_before, step, step_started_at, created_at, updated_at, mode)
           SELECT ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM release_hold WHERE target_id = ? AND held = 1)
             AND NOT EXISTS (SELECT 1 FROM release_runs
               WHERE target_id = ? AND step NOT IN ${TERMINAL})`,
        )
        .run(
          run.targetId,
          run.attemptId,
          run.baseSha,
          JSON.stringify(run.heads),
          run.baseSha,
          now,
          now,
          now,
          run.mode,
          run.targetId,
          run.targetId,
        );
      return result.changes === 1;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SQLITE_CONSTRAINT_UNIQUE")
        return false;
      throw error;
    }
  }

  claim(run: RunRow, token: string, now: number, leaseMs: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE release_runs SET claim_token = ?, claimed_until = ?
           WHERE target_id = ? AND attempt_id = ? AND step = ?
             AND (claimed_until IS NULL OR claimed_until <= ?)`,
        )
        .run(token, now + leaseMs, run.targetId, run.attemptId, run.step, now).changes === 1
    );
  }

  release(run: RunRow, token: string): void {
    this.db
      .prepare(
        `UPDATE release_runs SET claim_token = NULL, claimed_until = NULL
         WHERE target_id = ? AND attempt_id = ? AND claim_token = ?`,
      )
      .run(run.targetId, run.attemptId, token);
  }

  update(run: RunRow, token: string, patch: RunPatch, now: number): void {
    const columns: string[] = [];
    const values: (string | number | null)[] = [];
    const set = (column: string, value: string | number | null) => {
      columns.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.step !== undefined) set("step", patch.step);
    if (patch.heads !== undefined) set("heads_json", JSON.stringify(patch.heads));
    if (patch.candidateSha !== undefined) set("candidate_sha", patch.candidateSha);
    if (patch.worktree !== undefined) set("worktree", patch.worktree);
    if (patch.intent !== undefined)
      set("intent_json", patch.intent === null ? null : JSON.stringify(patch.intent));
    if (patch.verifyRetries !== undefined) set("verify_retries", patch.verifyRetries);
    if (patch.stepStartedAt !== undefined) set("step_started_at", patch.stepStartedAt);
    if (patch.outcome !== undefined) set("outcome", patch.outcome);
    if (patch.detail !== undefined) set("detail", patch.detail);
    if (patch.tail !== undefined)
      set("tail", patch.tail === null ? null : patch.tail.slice(-TAIL_LIMIT));
    set("updated_at", now);
    const changed = this.db
      .prepare(
        `UPDATE release_runs SET ${columns.join(", ")}
         WHERE target_id = ? AND attempt_id = ? AND claim_token = ?`,
      )
      .run(...values, run.targetId, run.attemptId, token).changes;
    if (changed !== 1) throw new Error("release run claim was lost");
  }

  stopForOwner(run: RunRow, token: string, detail: string, tail: string | null, now: number): void {
    this.db.transaction(() => {
      this.update(run, token, { step: "failed", outcome: "stopped_unknown", detail, tail }, now);
      this.setHold(run.targetId, true, detail, now);
    })();
  }
}
