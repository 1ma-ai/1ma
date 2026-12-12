import type Database from "better-sqlite3";
import { z } from "zod";
import { type Landing, RELEASE_MODES, type UsedLandings, type UsedRepos } from "./contract.js";
import {
  type Action,
  type Line,
  NOTHING_TO_RETRY,
  type NotDeployableCause,
  type PrDetail,
  type Retryable,
  type SkipReason,
} from "./landing-core.js";

export type ReleaseMode = (typeof RELEASE_MODES)[number];
export const TAIL_LIMIT = 4000;

export function holdGeneration(stopKey: string): number | null {
  const match = /^hold:(\d+)$/.exec(stopKey);
  return match ? Number(match[1]) : null;
}

// In the order status names them.
export const HOLD_CAUSES = ["person", "kept", "plugin"] as const;
export type HoldCause = (typeof HOLD_CAUSES)[number];
export interface HoldRow {
  cause: HoldCause;
  generation: number;
  reason: string | null;
  actor: string;
  since: number;
  attempt: HeldAttempt | null;
}

export interface HeldAttempt {
  readonly id: string;
  readonly commit: string;
}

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
    review: z.string().min(1).optional(),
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
  repo: string | null;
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
  repo: string | null;
  retried_at: number | null;
  created_at: number;
  updated_at: number;
}

const TERMINAL = `('done', 'failed', 'stopped')`;
const FINISHED = `('done', 'failed')`;

type KeyedHead = { pr: number; sha: string; review?: string };

// A run stored before heads carried their review matches on the pull requests and heads alone.
function sameHeads(run: readonly KeyedHead[], heads: readonly KeyedHead[]): boolean {
  const reviewed = run.every((head) => head.review !== undefined);
  const key = (list: readonly KeyedHead[]) =>
    JSON.stringify(
      list
        .map(({ pr, sha, review }) => (reviewed ? [pr, sha, review ?? null] : [pr, sha]))
        .toSorted((a, b) => Number(a[0]) - Number(b[0])),
    );
  return key(run) === key(heads);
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
    repo: raw.repo,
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
    return (
      this.db.prepare(`SELECT 1 FROM release_holds WHERE target_id = ?`).get(targetId) !== undefined
    );
  }

  holds(targetId: string): HoldRow[] {
    const rows = this.db
      .prepare(
        `SELECT cause, generation, reason, actor, since, attempt_id, commit_sha
         FROM release_holds WHERE target_id = ?`,
      )
      .all(targetId) as (Omit<HoldRow, "attempt"> & {
      attempt_id: string | null;
      commit_sha: string | null;
    })[];
    return rows
      .map(({ attempt_id, commit_sha, ...row }) => ({
        ...row,
        attempt:
          attempt_id === null || commit_sha === null
            ? null
            : { id: attempt_id, commit: commit_sha },
      }))
      .sort((a, b) => HOLD_CAUSES.indexOf(a.cause) - HOLD_CAUSES.indexOf(b.cause));
  }

  // Writes the hold of `cause`, replacing an earlier one of the same cause, and returns its
  // generation.
  addHold(
    targetId: string,
    cause: HoldCause,
    reason: string | null,
    actor: string,
    now: number,
    attempt: HeldAttempt | null = null,
  ): number {
    return this.db.transaction(() => {
      const { generation } = this.db
        .prepare(
          `INSERT INTO release_hold_generations (target_id, generation) VALUES (?, 1)
           ON CONFLICT (target_id) DO UPDATE SET generation = generation + 1
           RETURNING generation`,
        )
        .get(targetId) as { generation: number };
      this.db
        .prepare(
          `INSERT OR REPLACE INTO release_holds
             (target_id, cause, generation, reason, actor, since, attempt_id, commit_sha)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          targetId,
          cause,
          generation,
          reason,
          actor,
          now,
          attempt?.id ?? null,
          attempt?.commit ?? null,
        );
      return generation;
    })();
  }

  takeAgentRetry(targetId: string, fact: string, actor: string, now: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO release_agent_retries (target_id, fact, actor, at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(targetId, fact, actor, now).changes === 1
    );
  }

  agentRetried(targetId: string, fact: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM release_agent_retries WHERE target_id = ? AND fact = ?`)
        .get(targetId, fact) !== undefined
    );
  }

  journal(targetId: string, actor: string, action: string, outcome: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO release_acts (target_id, actor, action, outcome, at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(targetId, actor, action, outcome.slice(0, 500), now);
  }

  agentRetries(targetId: string, limit: number) {
    return this.db
      .prepare(
        `SELECT fact, actor, at FROM release_agent_retries WHERE target_id = ? ORDER BY at DESC LIMIT ?`,
      )
      .all(targetId, limit) as { fact: string; actor: string; at: number }[];
  }

  acts(targetId: string, limit: number) {
    return this.db
      .prepare(
        `SELECT actor, action, outcome, at FROM release_acts WHERE target_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(targetId, limit) as { actor: string; action: string; outcome: string; at: number }[];
  }

  // Lifts the holds of `causes`; with `generation`, only a hold of that generation.
  liftHolds(targetId: string, causes: readonly HoldCause[], generation?: number): number {
    return this.db
      .prepare(
        `DELETE FROM release_holds WHERE target_id = ?
           AND cause IN (SELECT value FROM json_each(?)) AND (? IS NULL OR generation = ?)`,
      )
      .run(targetId, JSON.stringify(causes), generation ?? null, generation ?? null).changes;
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
    heads: readonly KeyedHead[],
  ): boolean {
    return this.db
      .prepare<[string, string, string], { heads_json: string }>(
        `SELECT heads_json FROM release_runs WHERE target_id = ? AND mode = ? AND base_sha = ?
           AND retried_at IS NULL AND step IN ${FINISHED}`,
      )
      .all(targetId, mode, baseSha)
      .some((run) => sameHeads(z.array(runHeadSchema).parse(JSON.parse(run.heads_json)), heads));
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

  hold(targetId: string): { reason: string | null; since: number; cause: HoldCause } | null {
    const [first] = this.holds(targetId);
    return first === undefined
      ? null
      : { reason: first.reason, since: first.since, cause: first.cause };
  }

  insertRun(
    run: {
      targetId: string;
      attemptId: string;
      baseSha: string;
      heads: RunHead[];
      mode: ReleaseMode;
      repo?: string;
    },
    now: number,
  ): boolean {
    try {
      const result = this.db
        .prepare(
          `INSERT INTO release_runs (target_id, attempt_id, base_sha, heads_json,
             published_sha_before, step, step_started_at, created_at, updated_at, mode, repo)
           SELECT ?, ?, ?, ?, ?, 'preparing', ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM release_holds WHERE target_id = ?)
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
          run.repo ?? null,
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
      this.addHold(run.targetId, "plugin", detail, "plugin", now);
    })();
  }
}

export const LEASE_MS = 5 * 60_000;
export const DEADLINE_MARGIN_MS = 60_000;
export const KEEP_MS = 30 * 24 * 3_600_000;

export interface Lease {
  readonly targetId: string;
  readonly token: string;
}

export const MERGE_STATES = [
  "sending",
  "merged",
  "merged_elsewhere",
  "not_merged",
  "stopped",
] as const;
export type MergeState = (typeof MERGE_STATES)[number];
export const DEPLOY_STATES = ["running", "done", "failed", "not_run", "stopped"] as const;
export type DeployState = (typeof DEPLOY_STATES)[number];
export type DeployEnd = Exclude<DeployState, "running">;
export type MergeEnd =
  | { state: "merged"; mergeSha: string; parentSha: string }
  | { state: "merged_elsewhere" | "not_merged" | "stopped"; detail?: string | null };

interface LandingCommon {
  targetId: string;
  attemptId: string;
  deadline: number;
  detail: string | null;
  createdAt: number;
  endedAt: number | null;
}
export interface MergeLanding extends LandingCommon {
  kind: "merge";
  state: MergeState;
  repo: string;
  pr: number;
  head: string;
  base: string;
  mergeSha: string | null;
  parentSha: string | null;
  answerStatus: number | null;
  answerAt: number | null;
}
export interface DeployLanding extends LandingCommon {
  kind: "deploy";
  state: DeployState;
  commit: string;
  startedAt: number;
  retryOf: string | null;
}
export type LandingRow = MergeLanding | DeployLanding;

const landingCommon = {
  target_id: z.string(),
  attempt_id: z.string(),
  deadline: z.number(),
  detail: z.string().nullable(),
  created_at: z.number(),
  ended_at: z.number().nullable(),
};
const landingRaw = z.discriminatedUnion("kind", [
  z.object({
    ...landingCommon,
    kind: z.literal("merge"),
    state: z.enum(MERGE_STATES),
    repo: z.string(),
    pr: z.number().int(),
    head: z.string(),
    base: z.string(),
    merge_sha: z.string().nullable(),
    parent_sha: z.string().nullable(),
    answer_status: z.number().int().nullable(),
    answer_at: z.number().nullable(),
  }),
  z.object({
    ...landingCommon,
    kind: z.literal("deploy"),
    state: z.enum(DEPLOY_STATES),
    commit_sha: z.string(),
    started_at: z.number(),
    retry_of: z.string().nullable(),
  }),
]);

function toLanding(raw: unknown): LandingRow {
  const row = landingRaw.parse(raw);
  const common = {
    targetId: row.target_id,
    attemptId: row.attempt_id,
    deadline: row.deadline,
    detail: row.detail,
    createdAt: row.created_at,
    endedAt: row.ended_at,
  };
  if (row.kind === "deploy")
    return {
      kind: "deploy",
      ...common,
      state: row.state,
      commit: row.commit_sha,
      startedAt: row.started_at,
      retryOf: row.retry_of,
    };
  return {
    kind: "merge",
    ...common,
    state: row.state,
    repo: row.repo,
    pr: row.pr,
    head: row.head,
    base: row.base,
    mergeSha: row.merge_sha,
    parentSha: row.parent_sha,
    answerStatus: row.answer_status,
    answerAt: row.answer_at,
  };
}

export const BUILD_FACT_VERDICTS = ["red", "missing"] as const;
export type BuildFact = {
  kind: "build";
  sha: string;
  verdict: (typeof BUILD_FACT_VERDICTS)[number];
};
export type ReportedFact =
  | { kind: "attempt"; id: string }
  | BuildFact
  | { kind: "blocked"; pr: number; head: string };

export function factKey(fact: ReportedFact): string {
  switch (fact.kind) {
    case "attempt":
      return fact.id;
    case "build":
      return `build:${fact.sha}:${fact.verdict}`;
    case "blocked":
      return `blocked:${fact.pr}:${fact.head}`;
  }
}

export type ConditionInput =
  | { kind: "build_missing"; sha: string; since: number }
  | {
      kind: "pr";
      pr: number;
      head: string;
      since: number;
      blockedSince: number | null;
      refusals: number;
      backoffUntil: number | null;
      readAt: number | null;
      detail: PrDetail | null;
    }
  | { kind: "unreadable"; fact: string; since: number; count: number }
  | { kind: "deploy_not_run"; reason: string; since: number; count: number; retryAt: number | null }
  | {
      kind: "deploy_blocked";
      plugins: readonly string[];
      since: number;
      count: number;
      retryAt: number | null;
    }
  | { kind: "mismatch"; sha: string; since: number; count: number };
export type ConditionRow = ConditionInput & { readonly key: string; readonly updatedAt: number };

export function conditionKey(input: ConditionInput): string {
  return input.kind === "pr" ? `pr:${input.pr}` : input.kind;
}

const prDetailSchema = z
  .object({
    open: z.boolean(),
    draft: z.boolean(),
    base: z.string(),
    head: z.string(),
    mergeable: z.string(),
  })
  .strict();
const pluginsSchema = z.array(z.string());
const conditionCommon = {
  target_id: z.string(),
  key: z.string(),
  since: z.number(),
  count: z.number().int(),
  updated_at: z.number(),
};
const conditionRaw = z.discriminatedUnion("kind", [
  z.object({ ...conditionCommon, kind: z.literal("build_missing"), sha: z.string() }),
  z.object({
    ...conditionCommon,
    kind: z.literal("pr"),
    pr: z.number().int(),
    sha: z.string(),
    detail: z.string().nullable(),
    read_at: z.number().nullable(),
    blocked_since: z.number().nullable(),
    until: z.number().nullable(),
  }),
  z.object({ ...conditionCommon, kind: z.literal("unreadable"), detail: z.string() }),
  z.object({
    ...conditionCommon,
    kind: z.literal("deploy_not_run"),
    detail: z.string(),
    until: z.number().nullable(),
  }),
  z.object({
    ...conditionCommon,
    kind: z.literal("deploy_blocked"),
    detail: z.string(),
    until: z.number().nullable(),
  }),
  z.object({ ...conditionCommon, kind: z.literal("mismatch"), sha: z.string() }),
]);

function json<T>(schema: z.ZodType<T>, text: string): T {
  return schema.parse(JSON.parse(text));
}

function toCondition(raw: unknown): ConditionRow {
  const row = conditionRaw.parse(raw);
  const meta = { key: row.key, updatedAt: row.updated_at, since: row.since };
  switch (row.kind) {
    case "build_missing":
      return { ...meta, kind: row.kind, sha: row.sha };
    case "pr":
      return {
        ...meta,
        kind: row.kind,
        pr: row.pr,
        head: row.sha,
        blockedSince: row.blocked_since,
        refusals: row.count,
        backoffUntil: row.until,
        readAt: row.read_at,
        detail: row.detail === null ? null : json(prDetailSchema, row.detail),
      };
    case "unreadable":
      return { ...meta, kind: row.kind, fact: row.detail, count: row.count };
    case "deploy_not_run":
      return { ...meta, kind: row.kind, reason: row.detail, count: row.count, retryAt: row.until };
    case "deploy_blocked":
      return {
        ...meta,
        kind: row.kind,
        plugins: json(pluginsSchema, row.detail),
        count: row.count,
        retryAt: row.until,
      };
    case "mismatch":
      return { ...meta, kind: row.kind, sha: row.sha, count: row.count };
  }
}

function conditionColumns(input: ConditionInput) {
  const columns = {
    key: conditionKey(input),
    kind: input.kind,
    pr: null as number | null,
    sha: null as string | null,
    since: input.since,
    count: 0,
    detail: null as string | null,
    readAt: null as number | null,
    blockedSince: null as number | null,
    until: null as number | null,
  };
  switch (input.kind) {
    case "build_missing":
      return { ...columns, sha: input.sha };
    case "pr":
      return {
        ...columns,
        pr: input.pr,
        sha: input.head,
        count: input.refusals,
        detail: input.detail === null ? null : JSON.stringify(prDetailSchema.parse(input.detail)),
        readAt: input.readAt,
        blockedSince: input.blockedSince,
        until: input.backoffUntil,
      };
    case "unreadable":
      return { ...columns, count: input.count, detail: input.fact };
    case "deploy_not_run":
      return { ...columns, count: input.count, detail: input.reason, until: input.retryAt };
    case "deploy_blocked":
      return {
        ...columns,
        count: input.count,
        detail: JSON.stringify(input.plugins),
        until: input.retryAt,
      };
    case "mismatch":
      return { ...columns, sha: input.sha, count: input.count };
  }
}

const SKIP_REASONS = {
  backoff: "backoff",
  not_read: "not_read",
  closed: "closed",
  draft: "draft",
  base: "base",
  head_changed: "head_changed",
  conflict: "conflict",
  blocked: "blocked",
  unknown_mergeability: "unknown_mergeability",
  not_based_on_main: "not_based_on_main",
} as const satisfies { [K in SkipReason]: K };
const NOT_DEPLOYABLE_CAUSES = {
  failed: "failed",
  prepare_failed: "prepare_failed",
  red: "red",
  missing: "missing",
} as const satisfies { [K in NotDeployableCause]: K };

const lineVariant = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  z.object({ kind: z.literal(kind), ...shape }).strict();
export const lineSchema = z.discriminatedUnion("kind", [
  lineVariant("landing", {}),
  lineVariant("held", { reason: z.string().nullable() }),
  lineVariant("unreadable", { fact: z.string() }),
  lineVariant("github_limit", { until: z.number(), reason: z.string() }),
  lineVariant("record_unknown", {}),
  lineVariant("stop_pending", { commit: z.string() }),
  lineVariant("off_main", { commit: z.string() }),
  lineVariant("retry_at", { at: z.number(), blocked: z.boolean() }),
  lineVariant("up_to_date", { sha: z.string() }),
  lineVariant("build_running", { sha: z.string() }),
  lineVariant("build_missing", { sha: z.string(), since: z.number() }),
  lineVariant("none_mergeable", {
    skipped: z
      .array(z.object({ pr: z.number().int(), reason: z.enum(SKIP_REASONS) }).strict())
      .readonly(),
  }),
  lineVariant("not_deployable", {
    sha: z.string(),
    cause: z.enum(NOT_DEPLOYABLE_CAUSES),
    reason: z.string().nullable(),
  }),
  lineVariant("merging", { pr: z.number().int(), sha: z.string() }),
  lineVariant("deploying", { sha: z.string() }),
]);
export const actionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("idle") }).strict(),
  z.object({ kind: z.literal("wait") }).strict(),
  z
    .object({
      kind: z.literal("merge"),
      pr: z.number().int(),
      head: z.string(),
      main: z.string(),
      gate: z.enum(["normal", "repair"]),
    })
    .strict(),
  z
    .object({ kind: z.literal("deploy"), commit: z.string(), retryOf: z.string().nullable() })
    .strict(),
]);
export const retryableSchema = z
  .object({
    attempt: z.object({ id: z.string(), commit: z.string() }).strict().nullable(),
    backoffs: z.array(z.number().int()).readonly(),
    retryAt: z.boolean(),
  })
  .strict()
  .readonly();

const COPIES_RETRYABLE: ReadonlySet<Line["kind"]> = new Set(["held", "landing"]);

export interface DecisionRow {
  targetId: string;
  mode: ReleaseMode;
  at: number;
  line: Line;
  action: Action;
  retryable: Retryable;
}

const decisionRaw = z.object({
  target_id: z.string(),
  mode: z.enum(RELEASE_MODES),
  at: z.number(),
  line: z.string(),
  action: z.string(),
  pr: z.number().nullable(),
  head: z.string().nullable(),
  sha: z.string().nullable(),
  gate: z.string().nullable(),
  retry_of: z.string().nullable(),
  retryable: z.string(),
});

function toDecision(raw: unknown): DecisionRow {
  const row = decisionRaw.parse(raw);
  const action =
    row.action === "merge"
      ? { kind: row.action, pr: row.pr, head: row.head, main: row.sha, gate: row.gate }
      : row.action === "deploy"
        ? { kind: row.action, commit: row.sha, retryOf: row.retry_of }
        : { kind: row.action };
  return {
    targetId: row.target_id,
    mode: row.mode,
    at: row.at,
    line: json(lineSchema, row.line),
    action: actionSchema.parse(action),
    retryable: json(retryableSchema, row.retryable),
  };
}

function actionColumns(action: Action) {
  switch (action.kind) {
    case "merge":
      return {
        pr: action.pr,
        head: action.head,
        sha: action.main,
        gate: action.gate,
        retryOf: null,
      };
    case "deploy":
      return { pr: null, head: null, sha: action.commit, gate: null, retryOf: action.retryOf };
    default:
      return { pr: null, head: null, sha: null, gate: null, retryOf: null };
  }
}

const signature = (row: Pick<DecisionRow, "mode" | "line" | "action" | "retryable">) =>
  JSON.stringify([row.mode, row.line, row.action, row.retryable]);

export interface RetryRow {
  targetId: string;
  attemptId: string;
  commit: string;
  at: number;
}

export const LANDING_MESSAGE_KINDS = [
  "on_server",
  "failed",
  "not_restored",
  "build_red",
  "build_missing",
  "blocked",
] as const;
export interface OutboxMessage {
  serverId: string;
  threadId: string;
  repo: string;
  pr: number;
  headSha: string;
  kind: (typeof LANDING_MESSAGE_KINDS)[number];
  text: string;
}

// A deploy result for a pull request with no address yet: kept until an address appears.
export type OwedMessage = Omit<OutboxMessage, "serverId" | "threadId" | "headSha">;

export interface OwedRow extends OwedMessage {
  factKey: string;
}

export const INCIDENT_KINDS = [
  "attempt",
  "build",
  "blocked",
  "no_address",
  "hold",
  "condition",
] as const;
export interface IncidentInput {
  key: string;
  kind: (typeof INCIDENT_KINDS)[number];
  detail: string | null;
}
export interface IncidentRow extends IncidentInput {
  id: number;
  targetId: string;
  at: number;
}
const incidentRaw = z.object({
  id: z.number().int(),
  target_id: z.string(),
  key: z.string(),
  kind: z.enum(INCIDENT_KINDS),
  detail: z.string().nullable(),
  at: z.number(),
});

export interface PruneCounts {
  landings: number;
  decisions: number;
  reported: number;
  incidents: number;
  retries: number;
}

const LIVE_LANDING = `('sending', 'running')`;
const FENCE = `EXISTS (SELECT 1 FROM release_target_lease l
  WHERE l.target_id = @targetId AND l.token = @token AND l.until > @now)`;
const BOOTSTRAP = "bootstrap";

export class LandingStore {
  constructor(private readonly db: Database.Database) {}

  takeLease(targetId: string, token: string, now: number): Lease | null {
    const changes = this.db
      .prepare(
        `INSERT INTO release_target_lease (target_id, token, until) VALUES (?, ?, ?)
         ON CONFLICT (target_id) DO UPDATE SET token = excluded.token, until = excluded.until
         WHERE release_target_lease.until <= ? OR release_target_lease.token = excluded.token`,
      )
      .run(targetId, token, now + LEASE_MS, now).changes;
    return changes === 1 ? { targetId, token } : null;
  }

  renewLease(lease: Lease, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE release_target_lease SET until = ?
           WHERE target_id = ? AND token = ? AND until > ?`,
        )
        .run(now + LEASE_MS, lease.targetId, lease.token, now).changes === 1
    );
  }

  releaseLease(lease: Lease): void {
    this.db
      .prepare(`DELETE FROM release_target_lease WHERE target_id = ? AND token = ?`)
      .run(lease.targetId, lease.token);
  }

  holdsLease(lease: Lease, now: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM release_target_lease WHERE target_id = ? AND token = ? AND until > ?`,
        )
        .get(lease.targetId, lease.token, now) !== undefined
    );
  }

  private fenced<T>(lease: Lease, now: number, write: () => T): T | null {
    return this.db.transaction(() => (this.holdsLease(lease, now) ? write() : null)).immediate();
  }

  private fence(lease: Lease, now: number) {
    return { targetId: lease.targetId, token: lease.token, now };
  }

  insertMerge(
    lease: Lease,
    merge: { attemptId: string; repo: string; pr: number; head: string; base: string },
    now: number,
  ): boolean {
    return this.admit(lease, now, {
      attemptId: merge.attemptId,
      kind: "merge",
      state: "sending",
      repo: merge.repo,
      pr: merge.pr,
      head: merge.head,
      base: merge.base,
      commit: null,
      startedAt: null,
      retryOf: null,
    });
  }

  insertDeploy(
    lease: Lease,
    deploy: { attemptId: string; commit: string; retryOf: string | null; repo: string },
    now: number,
  ): boolean {
    return this.db.transaction(() => {
      if (
        !this.admit(lease, now, {
          attemptId: deploy.attemptId,
          kind: "deploy",
          state: "running",
          repo: null,
          pr: null,
          head: null,
          base: null,
          commit: deploy.commit,
          startedAt: now,
          retryOf: deploy.retryOf,
        })
      )
        return false;
      this.db
        .prepare("INSERT OR IGNORE INTO release_deploy_repos (target_id, repo) VALUES (?, ?)")
        .run(lease.targetId, deploy.repo);
      return true;
    })();
  }

  private admit(
    lease: Lease,
    now: number,
    row: {
      attemptId: string;
      kind: LandingRow["kind"];
      state: "sending" | "running";
      repo: string | null;
      pr: number | null;
      head: string | null;
      base: string | null;
      commit: string | null;
      startedAt: number | null;
      retryOf: string | null;
    },
  ): boolean {
    try {
      return (
        this.db
          .prepare(
            `INSERT INTO release_landings (target_id, attempt_id, kind, state, repo, pr, head, base,
               commit_sha, started_at, retry_of, deadline, created_at)
             SELECT @targetId, @attemptId, @kind, @state, @repo, @pr, @head, @base, @commit,
               @startedAt, @retryOf, l.until - @margin, @now
             FROM release_target_lease l
             WHERE l.target_id = @targetId AND l.token = @token AND l.until - @margin > @now
               AND NOT EXISTS (SELECT 1 FROM release_holds h WHERE h.target_id = @targetId)
               AND NOT EXISTS (SELECT 1 FROM release_runs r
                 WHERE r.target_id = @targetId AND r.step NOT IN ${TERMINAL})`,
          )
          .run({ ...this.fence(lease, now), ...row, margin: DEADLINE_MARGIN_MS }).changes === 1
      );
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "SQLITE_CONSTRAINT_UNIQUE")
        return false;
      throw error;
    }
  }

  liveLanding(targetId: string): LandingRow | null {
    const raw = this.db
      .prepare(`SELECT * FROM release_landings WHERE target_id = ? AND state IN ${LIVE_LANDING}`)
      .get(targetId);
    return raw === undefined ? null : toLanding(raw);
  }

  landing(targetId: string, attemptId: string): LandingRow | null {
    const raw = this.db
      .prepare(`SELECT * FROM release_landings WHERE target_id = ? AND attempt_id = ?`)
      .get(targetId, attemptId);
    return raw === undefined ? null : toLanding(raw);
  }

  mergedHeads(targetId: string): Set<string> {
    return new Set(
      this.db
        .prepare<[string], { pr: number; head: string }>(
          `SELECT pr, head FROM release_landings WHERE target_id = ? AND kind = 'merge'
             AND state IN ('merged', 'merged_elsewhere')`,
        )
        .all(targetId)
        .map((row) => `${row.pr}:${row.head}`),
    );
  }

  mergedBy(targetId: string, sha: string): number | null {
    const row = this.db
      .prepare<[string, string], { pr: number }>(
        `SELECT pr FROM release_landings WHERE target_id = ? AND kind = 'merge'
           AND state = 'merged' AND merge_sha = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(targetId, sha);
    return row?.pr ?? null;
  }

  recordMergeAnswer(lease: Lease, attemptId: string, status: number, now: number): boolean {
    return (
      this.db
        .prepare(
          `UPDATE release_landings SET answer_status = @status, answer_at = @now
           WHERE target_id = @targetId AND attempt_id = @attemptId AND kind = 'merge'
             AND state = 'sending' AND answer_status IS NULL AND ${FENCE}`,
        )
        .run({ ...this.fence(lease, now), attemptId, status }).changes === 1
    );
  }

  endMerge(lease: Lease, attemptId: string, end: MergeEnd, now: number): boolean {
    const merged =
      end.state === "merged"
        ? { mergeSha: end.mergeSha, parentSha: end.parentSha, detail: null }
        : { mergeSha: null, parentSha: null, detail: end.detail ?? null };
    return (
      this.db
        .prepare(
          `UPDATE release_landings SET state = @state, ended_at = @now, merge_sha = @mergeSha,
             parent_sha = @parentSha, detail = @detail
           WHERE target_id = @targetId AND attempt_id = @attemptId AND kind = 'merge'
             AND state = 'sending' AND ${FENCE}`,
        )
        .run({ ...this.fence(lease, now), attemptId, state: end.state, ...merged }).changes === 1
    );
  }

  endDeploy(
    lease: Lease,
    attemptId: string,
    state: DeployEnd,
    detail: string | null,
    now: number,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE release_landings SET state = @state, ended_at = @now, detail = @detail
           WHERE target_id = @targetId AND attempt_id = @attemptId AND kind = 'deploy'
             AND state = 'running' AND ${FENCE}`,
        )
        .run({ ...this.fence(lease, now), attemptId, state, detail }).changes === 1
    );
  }

  conditions(targetId: string): ConditionRow[] {
    return this.db
      .prepare(`SELECT * FROM release_conditions WHERE target_id = ? ORDER BY key`)
      .all(targetId)
      .map(toCondition);
  }

  condition(targetId: string, key: string): ConditionRow | null {
    const raw = this.db
      .prepare(`SELECT * FROM release_conditions WHERE target_id = ? AND key = ?`)
      .get(targetId, key);
    return raw === undefined ? null : toCondition(raw);
  }

  putCondition(lease: Lease, input: ConditionInput, now: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO release_conditions (target_id, key, kind, pr, sha, since, count, detail,
             read_at, blocked_since, until, updated_at)
           SELECT @targetId, @key, @kind, @pr, @sha, @since, @count, @detail, @readAt,
             @blockedSince, @until, @now
           WHERE ${FENCE}
           ON CONFLICT (target_id, key) DO UPDATE SET kind = excluded.kind, pr = excluded.pr,
             sha = excluded.sha, since = excluded.since, count = excluded.count,
             detail = excluded.detail, read_at = excluded.read_at,
             blocked_since = excluded.blocked_since, until = excluded.until,
             updated_at = excluded.updated_at`,
        )
        .run({ ...this.fence(lease, now), ...conditionColumns(input) }).changes === 1
    );
  }

  deleteCondition(lease: Lease, key: string, now: number): boolean {
    return (
      this.fenced(lease, now, () => {
        this.db
          .prepare(`DELETE FROM release_conditions WHERE target_id = ? AND key = ?`)
          .run(lease.targetId, key);
        return true;
      }) ?? false
    );
  }

  missingSince(targetId: string): { sha: string; since: number } | null {
    const row = this.condition(targetId, "build_missing");
    return row?.kind === "build_missing" ? { sha: row.sha, since: row.since } : null;
  }

  retryAt(targetId: string): { at: number; blocked: boolean } | null {
    let found: { at: number; blocked: boolean } | null = null;
    for (const row of this.conditions(targetId)) {
      if (row.kind !== "deploy_not_run" && row.kind !== "deploy_blocked") continue;
      if (row.retryAt !== null && (found === null || row.retryAt > found.at))
        found = { at: row.retryAt, blocked: row.kind === "deploy_blocked" };
    }
    return found;
  }

  newestDecision(targetId: string, skip: readonly Line["kind"][] = []): DecisionRow | null {
    const raw = this.db
      .prepare(
        `SELECT * FROM release_decisions
         WHERE target_id = ? AND reason NOT IN (SELECT value FROM json_each(?))
         ORDER BY id DESC LIMIT 1`,
      )
      .get(targetId, JSON.stringify(skip));
    return raw === undefined ? null : toDecision(raw);
  }

  writeDecision(
    lease: Lease,
    mode: ReleaseMode,
    decision: { action: Action; line: Line; retryable: Retryable },
    now: number,
  ): "written" | "unchanged" | "fenced" {
    const result = this.fenced(lease, now, () => {
      const newest = this.newestDecision(lease.targetId);
      const next = {
        mode,
        line: lineSchema.parse(decision.line),
        action: actionSchema.parse(decision.action),
        retryable: retryableSchema.parse(
          COPIES_RETRYABLE.has(decision.line.kind)
            ? (newest?.retryable ?? NOTHING_TO_RETRY)
            : decision.retryable,
        ),
      };
      if (newest !== null && signature(newest) === signature(next)) return "unchanged" as const;
      this.db
        .prepare(
          `INSERT INTO release_decisions (target_id, mode, at, line, reason, action, pr, head, sha,
             gate, retry_of, retryable)
           VALUES (@targetId, @mode, @now, @line, @reason, @action, @pr, @head, @sha, @gate,
             @retryOf, @retryable)`,
        )
        .run({
          targetId: lease.targetId,
          now,
          mode,
          line: JSON.stringify(next.line),
          reason: next.line.kind,
          action: next.action.kind,
          ...actionColumns(next.action),
          retryable: JSON.stringify(next.retryable),
        });
      return "written" as const;
    });
    return result ?? "fenced";
  }

  grantRetry(targetId: string, retryable: Retryable, now: number): void {
    this.db.transaction(() => {
      if (retryable.attempt !== null)
        this.db
          .prepare(
            `INSERT OR REPLACE INTO release_retries (target_id, attempt_id, commit_sha, at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(targetId, retryable.attempt.id, retryable.attempt.commit, now);
      if (retryable.backoffs.length > 0)
        this.db
          .prepare(
            `UPDATE release_conditions SET count = 0, until = NULL, updated_at = ?
             WHERE target_id = ? AND kind = 'pr' AND pr IN (SELECT value FROM json_each(?))`,
          )
          .run(now, targetId, JSON.stringify(retryable.backoffs));
      if (retryable.retryAt)
        this.db
          .prepare(
            `UPDATE release_conditions SET until = NULL, updated_at = ?
             WHERE target_id = ? AND kind IN ('deploy_not_run', 'deploy_blocked')`,
          )
          .run(now, targetId);
    })();
  }

  permissions(targetId: string): RetryRow[] {
    return this.db
      .prepare<[string], { attempt_id: string; commit_sha: string; at: number }>(
        `SELECT attempt_id, commit_sha, at FROM release_retries WHERE target_id = ?
         ORDER BY at, attempt_id`,
      )
      .all(targetId)
      .map((row) => ({ targetId, attemptId: row.attempt_id, commit: row.commit_sha, at: row.at }));
  }

  dropRetries(lease: Lease, held: ReadonlySet<string>, now: number): number | null {
    return this.fenced(lease, now, () => this.deleteUnheldRetries(lease.targetId, held));
  }

  private deleteUnheldRetries(targetId: string, held: ReadonlySet<string>): number {
    return this.db
      .prepare(
        `DELETE FROM release_retries WHERE target_id = ?
           AND attempt_id NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(targetId, JSON.stringify([...held])).changes;
  }

  reportedAttempts(targetId: string): Set<string> {
    return new Set(
      this.db
        .prepare<[string], { fact: string }>(
          `SELECT fact FROM release_reported WHERE target_id = ? AND kind = 'attempt'`,
        )
        .all(targetId)
        .map((row) => row.fact),
    );
  }

  isReported(targetId: string, fact: ReportedFact): boolean {
    return this.hasFact(targetId, fact.kind, factKey(fact));
  }

  isBootstrapped(targetId: string): boolean {
    return this.hasFact(targetId, BOOTSTRAP, BOOTSTRAP);
  }

  private hasFact(targetId: string, kind: string, fact: string): boolean {
    return (
      this.db
        .prepare(`SELECT 1 FROM release_reported WHERE target_id = ? AND kind = ? AND fact = ?`)
        .get(targetId, kind, fact) !== undefined
    );
  }

  private insertFact(targetId: string, kind: string, fact: string, now: number): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO release_reported (target_id, kind, fact, at) VALUES (?, ?, ?, ?)`,
      )
      .run(targetId, kind, fact, now);
  }

  bootstrap(lease: Lease, endedAttempts: readonly string[], now: number): boolean {
    return (
      this.fenced(lease, now, () => {
        if (this.isBootstrapped(lease.targetId)) return false;
        for (const id of endedAttempts) this.insertFact(lease.targetId, "attempt", id, now);
        this.insertFact(lease.targetId, BOOTSTRAP, BOOTSTRAP, now);
        return true;
      }) ?? false
    );
  }

  report(
    lease: Lease,
    report: {
      fact: ReportedFact;
      messages: readonly OutboxMessage[];
      incidents: readonly IncidentInput[];
      owed?: readonly OwedMessage[];
    },
    now: number,
  ): "reported" | "already" | "fenced" {
    const result = this.fenced(lease, now, () => {
      const { targetId } = lease;
      const key = factKey(report.fact);
      if (this.hasFact(targetId, report.fact.kind, key)) return "already" as const;
      this.insertFact(targetId, report.fact.kind, key, now);
      for (const message of report.messages)
        this.db
          .prepare(
            `INSERT OR IGNORE INTO release_messages (message_id, attempt_id, server_id, thread_id,
               repo, pr, head_sha, kind, text, state, next_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .run(
            `${targetId}:${key}:${message.pr}`,
            key,
            message.serverId,
            message.threadId,
            message.repo,
            message.pr,
            message.headSha,
            message.kind,
            message.text,
            now,
            now,
            now,
          );
      for (const owed of report.owed ?? [])
        this.db
          .prepare(
            `INSERT OR IGNORE INTO release_owed (target_id, fact_key, repo, pr, kind, text, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(targetId, key, owed.repo, owed.pr, owed.kind, owed.text, now);
      this.insertIncidents(targetId, report.incidents, now);
      return "reported" as const;
    });
    return result ?? "fenced";
  }

  owed(targetId: string): OwedRow[] {
    return this.db
      .prepare<[string], OwedRow>(
        `SELECT fact_key AS factKey, repo, pr, kind, text FROM release_owed
         WHERE target_id = ? ORDER BY created_at, fact_key, pr`,
      )
      .all(targetId);
  }

  // The owed message goes into the outbox under the id it would have had, and leaves the list.
  deliverOwed(
    lease: Lease,
    owed: OwedRow,
    address: { serverId: string; threadId: string; headSha: string },
    now: number,
  ): boolean {
    return (
      this.fenced(lease, now, () => {
        const { targetId } = lease;
        this.db
          .prepare(`DELETE FROM release_owed WHERE target_id = ? AND fact_key = ? AND pr = ?`)
          .run(targetId, owed.factKey, owed.pr);
        this.db
          .prepare(
            `INSERT OR IGNORE INTO release_messages (message_id, attempt_id, server_id, thread_id,
               repo, pr, head_sha, kind, text, state, next_at, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
          )
          .run(
            `${targetId}:${owed.factKey}:${owed.pr}`,
            owed.factKey,
            address.serverId,
            address.threadId,
            owed.repo,
            owed.pr,
            address.headSha,
            owed.kind,
            owed.text,
            now,
            now,
            now,
          );
        return true;
      }) ?? false
    );
  }

  appendIncidents(lease: Lease, incidents: readonly IncidentInput[], now: number): number | null {
    return this.fenced(lease, now, () => this.insertIncidents(lease.targetId, incidents, now));
  }

  private insertIncidents(
    targetId: string,
    incidents: readonly IncidentInput[],
    now: number,
  ): number {
    let appended = 0;
    for (const incident of incidents)
      appended += this.db
        .prepare(
          `INSERT INTO release_incidents (target_id, key, kind, detail, at)
           SELECT ?, ?, ?, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM release_incidents WHERE target_id = ? AND key = ?)`,
        )
        .run(
          targetId,
          incident.key,
          incident.kind,
          incident.detail,
          now,
          targetId,
          incident.key,
        ).changes;
    return appended;
  }

  incidents(targetId: string): IncidentRow[] {
    return this.db
      .prepare(`SELECT * FROM release_incidents WHERE target_id = ? ORDER BY id`)
      .all(targetId)
      .map((raw) => {
        const row = incidentRaw.parse(raw);
        return {
          id: row.id,
          targetId: row.target_id,
          key: row.key,
          kind: row.kind,
          detail: row.detail,
          at: row.at,
        };
      });
  }

  prune(lease: Lease, held: ReadonlySet<string> | null, now: number): PruneCounts | null {
    const cutoff = now - KEEP_MS;
    const { targetId } = lease;
    return this.fenced(lease, now, () => {
      const run = (sql: string, ...params: (string | number)[]) =>
        this.db.prepare(sql).run(...params).changes;
      const landings = run(
        `DELETE FROM release_landings WHERE target_id = ? AND state NOT IN ${LIVE_LANDING}
           AND ended_at < ?`,
        targetId,
        cutoff,
      );
      const decisions = run(
        `DELETE FROM release_decisions WHERE target_id = ? AND at < ?
           AND id < (SELECT MAX(id) FROM release_decisions WHERE target_id = ?)`,
        targetId,
        cutoff,
        targetId,
      );
      let reported = run(
        `DELETE FROM release_reported WHERE target_id = ? AND kind IN ('build', 'blocked')
           AND at < ?`,
        targetId,
        cutoff,
      );
      if (held !== null)
        reported += run(
          `DELETE FROM release_reported WHERE target_id = ? AND kind = 'attempt'
             AND fact NOT IN (SELECT value FROM json_each(?))`,
          targetId,
          JSON.stringify([...held]),
        );
      const incidents = run(
        `DELETE FROM release_incidents WHERE target_id = ? AND at < ?
           AND id NOT IN (SELECT MAX(id) FROM release_incidents WHERE target_id = ? GROUP BY key)`,
        targetId,
        cutoff,
        targetId,
      );
      const retries = held === null ? 0 : this.deleteUnheldRetries(targetId, held);
      run(
        `DELETE FROM release_deploy_repos WHERE target_id = ? AND NOT EXISTS
           (SELECT 1 FROM release_landings WHERE target_id = ? AND kind = 'deploy')`,
        targetId,
        targetId,
      );
      return { landings, decisions, reported, incidents, retries };
    });
  }

  usedRepos(): UsedRepos {
    const rows = this.db
      .prepare<[], { target_id: string; repo: string }>(
        `SELECT DISTINCT target_id, repo FROM release_runs WHERE repo IS NOT NULL
         UNION SELECT DISTINCT target_id, repo FROM release_landings WHERE repo IS NOT NULL
         UNION SELECT DISTINCT target_id, repo FROM release_reviews
         UNION SELECT DISTINCT target_id, repo FROM release_incident_tasks
         UNION SELECT DISTINCT target_id, repo FROM release_owed
         UNION SELECT target_id, repo FROM release_deploy_repos`,
      )
      .all();
    const used = new Map<string, Set<string>>();
    for (const row of rows)
      used.set(row.target_id, (used.get(row.target_id) ?? new Set()).add(row.repo));
    return used;
  }

  // Deploys kept from before deploys recorded their repository get one when this version starts:
  // the repositories the target id's other history names, else the repository the id is configured
  // with now, the one it deployed for. An id with neither stays unbound. Returns whether any was bound.
  bindDeploys(targets: readonly { id: string; repo: string }[]) {
    const unbound = this.db
      .prepare<[], { target_id: string }>(
        `SELECT DISTINCT target_id FROM release_landings l WHERE kind = 'deploy'
           AND NOT EXISTS (SELECT 1 FROM release_deploy_repos d WHERE d.target_id = l.target_id)`,
      )
      .all();
    if (unbound.length === 0) return false;
    const used = this.usedRepos();
    const bind = this.db.prepare(
      "INSERT OR IGNORE INTO release_deploy_repos (target_id, repo) VALUES (?, ?)",
    );
    let bound = false;
    this.db.transaction(() => {
      for (const { target_id: id } of unbound) {
        const configured = targets.find((target) => target.id === id)?.repo;
        const repos = [...(used.get(id) ?? (configured === undefined ? [] : [configured]))];
        for (const repo of repos) bind.run(id, repo);
        bound ||= repos.length > 0;
      }
    })();
    return bound;
  }

  usedLandings(): UsedLandings {
    const rows = this.db
      .prepare<[], { target_id: string; landing: string }>(
        `SELECT DISTINCT target_id, 'push' AS landing FROM release_runs
         UNION SELECT DISTINCT target_id, 'github' FROM release_landings
         UNION SELECT DISTINCT target_id, 'github' FROM release_decisions`,
      )
      .all();
    const used = new Map<string, Set<Landing>>();
    for (const row of rows) {
      const landings = used.get(row.target_id) ?? new Set<Landing>();
      landings.add(z.enum(["push", "github"]).parse(row.landing));
      used.set(row.target_id, landings);
    }
    return used;
  }
}
