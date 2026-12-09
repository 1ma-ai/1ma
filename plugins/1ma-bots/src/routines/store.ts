import { randomUUID } from "node:crypto";
import { z } from "zod";
import { tags } from "../contract.js";
import { BotsError } from "../errors.js";
import { DAY_MS } from "../limits.js";
import type { BotStore } from "../store.js";
import { agentText } from "../../strings.js";
import { nextRunAfter, validateTrigger, type RoutineTrigger } from "./schedule.js";

export const ROUTINES_PER_BOT_MAX = 20;
export const RUNS_KEPT = 200;

export const ROUTINE_TABLES = `
  CREATE TABLE routines (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 0,
    paused_reason TEXT,
    trigger TEXT NOT NULL,
    message TEXT NOT NULL,
    proposed_by_thread_id TEXT,
    next_run_at INTEGER,
    last_run_at INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, id)
  );
  CREATE INDEX routines_by_bot ON routines(owner_id, bot_id);
  CREATE INDEX routines_due ON routines(owner_id, next_run_at)
    WHERE enabled = 1 AND paused_reason IS NULL;
  CREATE TABLE routine_runs (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    skip_reason TEXT,
    error TEXT,
    thread_id TEXT,
    project_id TEXT,
    provider_id TEXT,
    model TEXT,
    permission_mode TEXT,
    event_id TEXT,
    payload TEXT,
    scheduled_for INTEGER,
    start_attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER,
    active_at INTEGER,
    failed_request_id TEXT,
    failed_at INTEGER,
    notified_at INTEGER,
    timed_out_at INTEGER,
    created_at INTEGER NOT NULL,
    started_at INTEGER,
    finished_at INTEGER,
    PRIMARY KEY (owner_id, id)
  );
  CREATE UNIQUE INDEX routine_runs_one_open ON routine_runs(owner_id, routine_id)
    WHERE status IN ('queued', 'running');
  CREATE INDEX routine_runs_by_routine ON routine_runs(owner_id, routine_id, created_at);
  CREATE INDEX routine_runs_by_time ON routine_runs(owner_id, created_at);
  CREATE TABLE routine_run_threads (
    owner_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    PRIMARY KEY (owner_id, thread_id)
  );
  CREATE INDEX routine_run_threads_by_run ON routine_run_threads(owner_id, run_id);
  CREATE TRIGGER routines_removed AFTER DELETE ON routines BEGIN
    DELETE FROM routine_runs WHERE owner_id = OLD.owner_id AND routine_id = OLD.id;
  END;
  CREATE TRIGGER routine_runs_removed AFTER DELETE ON routine_runs BEGIN
    DELETE FROM routine_run_threads WHERE owner_id = OLD.owner_id AND run_id = OLD.id;
  END;`;

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "skipped" | "timed_out";
export type SkipReason = "missed" | "previous-waiting" | "previous-running" | "daily-cap";
export type PausedReason = "configuration" | "failures" | "coworker-hidden";
const OPEN = "status IN ('queued', 'running')";

const triggerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("schedule"), cron: z.string(), timezone: z.string() }),
  z.object({ type: z.literal("once"), runAt: z.number(), timezone: z.string().optional() }),
]);

export interface Routine {
  id: string;
  botId: string;
  name: string;
  enabled: boolean;
  pausedReason: PausedReason | null;
  trigger: RoutineTrigger;
  message: string;
  proposedByThreadId: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  consecutiveFailures: number;
}

interface RoutineRow {
  id: string;
  bot_id: string;
  name: string;
  enabled: number;
  paused_reason: PausedReason | null;
  trigger: string;
  message: string;
  proposed_by_thread_id: string | null;
  next_run_at: number | null;
  last_run_at: number | null;
  consecutive_failures: number;
}

export interface RoutineRun {
  id: string;
  routineId: string;
  trigger: "schedule" | "manual";
  status: RunStatus;
  skipReason: SkipReason | null;
  error: string | null;
  threadId: string | null;
  scheduledFor: number | null;
  startAttempts: number;
  retryAt: number | null;
  activeAt: number | null;
  failedRequestId: string | null;
  failedAt: number | null;
  notifiedAt: number | null;
  timedOutAt: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface StartSettings {
  projectId: string;
  providerId: string | null;
  model: string;
  permissionMode: string;
}

const RUN_COLUMNS = `id, routine_id AS routineId, trigger, status, skip_reason AS skipReason, error,
  thread_id AS threadId, scheduled_for AS scheduledFor, start_attempts AS startAttempts,
  retry_at AS retryAt, active_at AS activeAt, failed_request_id AS failedRequestId,
  failed_at AS failedAt, notified_at AS notifiedAt, timed_out_at AS timedOutAt,
  created_at AS createdAt,
  started_at AS startedAt, finished_at AS finishedAt`;

const toRoutine = (row: RoutineRow): Routine => ({
  id: row.id,
  botId: row.bot_id,
  name: row.name,
  enabled: row.enabled === 1,
  pausedReason: row.paused_reason,
  trigger: triggerSchema.parse(JSON.parse(row.trigger)),
  message: row.message,
  proposedByThreadId: row.proposed_by_thread_id,
  nextRunAt: row.next_run_at,
  lastRunAt: row.last_run_at,
  consecutiveFailures: row.consecutive_failures,
});

const changed = (store: BotStore) => store.changed(tags.routines);

const newId = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 16)}`;

export function getRoutine(store: BotStore, routineId: string): Routine | null {
  const row = store.database
    .prepare<[string, string], RoutineRow>("SELECT * FROM routines WHERE owner_id = ? AND id = ?")
    .get(store.owner, routineId);
  return row === undefined ? null : toRoutine(row);
}

export function routinesOf(store: BotStore, botId: string): Routine[] {
  return store.database
    .prepare<[string, string], RoutineRow>(
      "SELECT * FROM routines WHERE owner_id = ? AND bot_id = ? ORDER BY created_at, id",
    )
    .all(store.owner, botId)
    .map(toRoutine);
}

export function createRoutine(
  store: BotStore,
  input: {
    botId: string;
    name: string;
    trigger: RoutineTrigger;
    message: string;
    enabled: boolean;
    proposedByThreadId?: string | null;
  },
  now: number,
): Routine {
  validateTrigger(input.trigger, now);
  return store.transaction(() => {
    const bot = store.get(input.botId);
    if (routinesOf(store, bot.id).length >= ROUTINES_PER_BOT_MAX)
      throw new BotsError("conflict", agentText.routines.tooMany(ROUTINES_PER_BOT_MAX));
    const id = newId("rtn");
    const pausedReason: PausedReason | null = bot.hidden ? "coworker-hidden" : null;
    store.database
      .prepare(
        `INSERT INTO routines (owner_id, id, bot_id, name, enabled, paused_reason, trigger, message,
           proposed_by_thread_id, next_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        store.owner,
        id,
        bot.id,
        input.name,
        Number(input.enabled),
        pausedReason,
        JSON.stringify(input.trigger),
        input.message,
        input.proposedByThreadId ?? null,
        input.enabled && pausedReason === null ? nextRunAfter(input.trigger, now) : null,
        now,
        now,
      );
    changed(store);
    return getRoutine(store, id)!;
  });
}

// Turning a routine on clears what paused it; it goes on from its next time.
export function setRoutineEnabled(
  store: BotStore,
  routineId: string,
  enabled: boolean,
  now: number,
): Routine {
  return store.transaction(() => {
    const routine = getRoutine(store, routineId);
    if (routine === null) throw new BotsError("not_found", agentText.routines.noRoutine(routineId));
    if (enabled && routine.trigger.type === "once" && nextRunAfter(routine.trigger, now) === null)
      throw new BotsError("conflict", agentText.routines.timePassed(routine.name, routine.id));
    const hidden = store.get(routine.botId).hidden;
    const pausedReason: PausedReason | null = hidden ? "coworker-hidden" : null;
    store.database
      .prepare(
        `UPDATE routines SET enabled = ?, paused_reason = ?, consecutive_failures = 0,
           proposed_by_thread_id = CASE WHEN ? THEN NULL ELSE proposed_by_thread_id END,
           next_run_at = ?, updated_at = ? WHERE owner_id = ? AND id = ?`,
      )
      .run(
        Number(enabled),
        pausedReason,
        Number(enabled),
        enabled && !hidden ? nextRunAfter(routine.trigger, now) : null,
        now,
        store.owner,
        routineId,
      );
    changed(store);
    return getRoutine(store, routineId)!;
  });
}

export function updateRoutine(
  store: BotStore,
  routineId: string,
  changes: { name?: string; trigger?: RoutineTrigger; message?: string },
  now: number,
): Routine {
  if (changes.trigger !== undefined) validateTrigger(changes.trigger, now);
  return store.transaction(() => {
    const routine = getRoutine(store, routineId);
    if (routine === null) throw new BotsError("not_found", agentText.routines.noRoutine(routineId));
    const trigger = changes.trigger ?? routine.trigger;
    const scheduled = routine.enabled && routine.pausedReason === null;
    store.database
      .prepare(
        `UPDATE routines SET name = ?, trigger = ?, message = ?, next_run_at = ?, updated_at = ?
         WHERE owner_id = ? AND id = ?`,
      )
      .run(
        changes.name ?? routine.name,
        JSON.stringify(trigger),
        changes.message ?? routine.message,
        scheduled && changes.trigger !== undefined ? nextRunAfter(trigger, now) : routine.nextRunAt,
        now,
        store.owner,
        routineId,
      );
    changed(store);
    return getRoutine(store, routineId)!;
  });
}

// Its runs and run tasks go with it (routines_removed, routine_runs_removed).
export function deleteRoutine(store: BotStore, routineId: string): boolean {
  const deleted =
    store.database
      .prepare("DELETE FROM routines WHERE owner_id = ? AND id = ?")
      .run(store.owner, routineId).changes > 0;
  if (deleted) changed(store);
  return deleted;
}

export function allRoutines(
  store: BotStore,
  limit: number,
): { routines: Routine[]; total: number } {
  const routines = store.database
    .prepare<[string, number], RoutineRow>(
      "SELECT * FROM routines WHERE owner_id = ? ORDER BY bot_id, created_at, id LIMIT ?",
    )
    .all(store.owner, limit)
    .map(toRoutine);
  const { n } = store.database
    .prepare<[string], { n: number }>("SELECT COUNT(*) AS n FROM routines WHERE owner_id = ?")
    .get(store.owner)!;
  return { routines, total: n };
}

// Routines an agent saved off for the owner to turn on, not turned on yet.
export function openProposalsOf(store: BotStore, botId: string): number {
  return store.database
    .prepare<[string, string], { n: number }>(
      `SELECT COUNT(*) AS n FROM routines WHERE owner_id = ? AND bot_id = ? AND enabled = 0
         AND proposed_by_thread_id IS NOT NULL`,
    )
    .get(store.owner, botId)!.n;
}

// A routine task would show a hidden coworker again, so its routines wait
// until it is shown.
export function holdRoutinesOf(store: BotStore, botId: string, hidden: boolean, now: number): void {
  if (hidden) {
    const held = store.database
      .prepare(
        `UPDATE routines SET paused_reason = 'coworker-hidden', next_run_at = NULL, updated_at = ?
         WHERE owner_id = ? AND bot_id = ? AND enabled = 1 AND paused_reason IS NULL`,
      )
      .run(now, store.owner, botId).changes;
    if (held > 0) changed(store);
    return;
  }
  const held = store.database
    .prepare<[string, string], RoutineRow>(
      `SELECT * FROM routines WHERE owner_id = ? AND bot_id = ?
         AND paused_reason = 'coworker-hidden'`,
    )
    .all(store.owner, botId)
    .map(toRoutine);
  const resume = store.database.prepare(
    `UPDATE routines SET paused_reason = NULL, next_run_at = ?, updated_at = ?
     WHERE owner_id = ? AND id = ?`,
  );
  for (const routine of held)
    resume.run(
      routine.enabled ? nextRunAfter(routine.trigger, now) : null,
      now,
      store.owner,
      routine.id,
    );
  if (held.length > 0) changed(store);
}

// Their runs and run tasks go with them (routines_removed, routine_runs_removed).
export function removeRoutinesOf(store: BotStore, botId: string): void {
  const removed = store.database
    .prepare("DELETE FROM routines WHERE owner_id = ? AND bot_id = ?")
    .run(store.owner, botId).changes;
  if (removed > 0) changed(store);
}

export function dueRoutines(store: BotStore, now: number, limit: number): Routine[] {
  return store.database
    .prepare<[string, number, number], RoutineRow>(
      `SELECT * FROM routines WHERE owner_id = ? AND enabled = 1 AND paused_reason IS NULL
         AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at, id LIMIT ?`,
    )
    .all(store.owner, now, limit)
    .map(toRoutine);
}

export function pauseRoutine(
  store: BotStore,
  routineId: string,
  reason: PausedReason,
  now: number,
): boolean {
  const paused =
    store.database
      .prepare(
        `UPDATE routines SET paused_reason = ?, next_run_at = NULL, updated_at = ?
         WHERE owner_id = ? AND id = ? AND paused_reason IS NULL`,
      )
      .run(reason, now, store.owner, routineId).changes > 0;
  if (paused) changed(store);
  return paused;
}

// Moves the routine past a slot only if no other sweep moved it first.
function moveOn(
  store: BotStore,
  routine: Routine,
  next: number | null,
  ranAt: number | null,
  now: number,
): boolean {
  const moved =
    store.database
      .prepare(
        `UPDATE routines SET next_run_at = ?, last_run_at = COALESCE(?, last_run_at), updated_at = ?
         WHERE owner_id = ? AND id = ? AND next_run_at = ? AND enabled = 1 AND paused_reason IS NULL`,
      )
      .run(next, ranAt, now, store.owner, routine.id, routine.nextRunAt).changes > 0;
  if (moved) changed(store);
  return moved;
}

function insertRun(
  store: BotStore,
  routineId: string,
  fields: {
    status: RunStatus;
    skipReason?: SkipReason;
    scheduledFor: number;
    trigger?: "schedule" | "manual";
  },
  now: number,
): string {
  const id = newId("run");
  store.database
    .prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, skip_reason,
         scheduled_for, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      store.owner,
      id,
      routineId,
      fields.trigger ?? "schedule",
      fields.status,
      fields.skipReason ?? null,
      fields.scheduledFor,
      now,
      fields.status === "skipped" ? now : null,
    );
  pruneRuns(store, routineId);
  changed(store);
  return id;
}

export function claimRun(
  store: BotStore,
  routine: Routine,
  slot: { scheduledFor: number; next: number | null },
  now: number,
): RoutineRun | null {
  return store.transaction(() => {
    if (!moveOn(store, routine, slot.next, now, now)) return null;
    return getRun(store, insertRun(store, routine.id, { status: "queued", ...slot }, now));
  });
}

// A run the owner asked for now; null while another run of the routine is open.
export function queueManualRun(store: BotStore, routineId: string, now: number): RoutineRun | null {
  return store.transaction(() => {
    if (openRunOf(store, routineId) !== null) return null;
    const id = insertRun(
      store,
      routineId,
      { status: "queued", scheduledFor: now, trigger: "manual" },
      now,
    );
    return getRun(store, id);
  });
}

export function skipSlot(
  store: BotStore,
  routine: Routine,
  slot: { scheduledFor: number; next: number | null },
  reason: SkipReason,
  now: number,
): boolean {
  return store.transaction(() => {
    if (!moveOn(store, routine, slot.next, null, now)) return false;
    insertRun(store, routine.id, { status: "skipped", skipReason: reason, ...slot }, now);
    return true;
  });
}

function pruneRuns(store: BotStore, routineId: string): void {
  store.database
    .prepare(
      `DELETE FROM routine_runs WHERE owner_id = ? AND id IN (
         SELECT id FROM routine_runs WHERE owner_id = ? AND routine_id = ? AND NOT (${OPEN})
         ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ${RUNS_KEPT})`,
    )
    .run(store.owner, store.owner, routineId);
}

export function getRun(store: BotStore, runId: string): RoutineRun | null {
  return (
    store.database
      .prepare<[string, string], RoutineRun>(
        `SELECT ${RUN_COLUMNS} FROM routine_runs WHERE owner_id = ? AND id = ?`,
      )
      .get(store.owner, runId) ?? null
  );
}

export function lastRunsOf(store: BotStore, routineId: string, limit: number): RoutineRun[] {
  return store.database
    .prepare<[string, string, number], RoutineRun>(
      `SELECT ${RUN_COLUMNS} FROM routine_runs WHERE owner_id = ? AND routine_id = ?
       ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(store.owner, routineId, limit);
}

export function runsOf(store: BotStore, routineId: string): RoutineRun[] {
  return store.database
    .prepare<[string, string], RoutineRun>(
      `SELECT ${RUN_COLUMNS} FROM routine_runs WHERE owner_id = ? AND routine_id = ?
       ORDER BY created_at, rowid`,
    )
    .all(store.owner, routineId);
}

export function openRuns(store: BotStore): RoutineRun[] {
  return store.database
    .prepare<[string], RoutineRun>(
      `SELECT ${RUN_COLUMNS} FROM routine_runs WHERE owner_id = ? AND ${OPEN} ORDER BY created_at`,
    )
    .all(store.owner);
}

export function openRunOf(store: BotStore, routineId: string): RoutineRun | null {
  return (
    store.database
      .prepare<[string, string], RoutineRun>(
        `SELECT ${RUN_COLUMNS} FROM routine_runs WHERE owner_id = ? AND routine_id = ? AND ${OPEN}`,
      )
      .get(store.owner, routineId) ?? null
  );
}

// Runs that started a task, skipped slots aside, in the last day.
export function runsInLastDay(store: BotStore, now: number): number {
  return store.database
    .prepare<[string, number], { n: number }>(
      `SELECT COUNT(*) AS n FROM routine_runs
       WHERE owner_id = ? AND created_at > ? AND status <> 'skipped'`,
    )
    .get(store.owner, now - DAY_MS)!.n;
}

export function noteStartAttempt(store: BotStore, runId: string, now: number): boolean {
  return (
    store.database
      .prepare(
        `UPDATE routine_runs SET start_attempts = start_attempts + 1, started_at = ?, retry_at = NULL
         WHERE owner_id = ? AND id = ? AND status = 'queued'`,
      )
      .run(now, store.owner, runId).changes > 0
  );
}

export function retryStartAt(store: BotStore, runId: string, at: number): void {
  store.database
    .prepare(
      "UPDATE routine_runs SET retry_at = ? WHERE owner_id = ? AND id = ? AND status = 'queued'",
    )
    .run(at, store.owner, runId);
}

export function attachThread(
  store: BotStore,
  runId: string,
  threadId: string,
  settings: StartSettings | null,
): boolean {
  return store.transaction(() => {
    const { changes } = store.database
      .prepare(
        `UPDATE routine_runs SET status = 'running', thread_id = ?, retry_at = NULL,
           project_id = COALESCE(?, project_id), provider_id = COALESCE(?, provider_id),
           model = COALESCE(?, model), permission_mode = COALESCE(?, permission_mode)
         WHERE owner_id = ? AND id = ?
           AND (status = 'queued' OR (status = 'running' AND thread_id = ?))`,
      )
      .run(
        threadId,
        settings?.projectId ?? null,
        settings?.providerId ?? null,
        settings?.model ?? null,
        settings?.permissionMode ?? null,
        store.owner,
        runId,
        threadId,
      );
    if (changes === 0) return false;
    recordLineage(store, threadId, runId);
    changed(store);
    return true;
  });
}

export function recordLineage(store: BotStore, threadId: string, runId: string): void {
  store.database
    .prepare(
      `INSERT INTO routine_run_threads (owner_id, thread_id, run_id) VALUES (?, ?, ?)
       ON CONFLICT DO NOTHING`,
    )
    .run(store.owner, threadId, runId);
}

// Every task ever recorded in a run, finished runs too.
export function lineageThreads(store: BotStore): Array<{ threadId: string; runId: string }> {
  return store.database
    .prepare<[string], { threadId: string; runId: string }>(
      `SELECT thread_id AS threadId, run_id AS runId FROM routine_run_threads WHERE owner_id = ?`,
    )
    .all(store.owner);
}

export function anyInLineage(store: BotStore, threadIds: readonly string[]): boolean {
  if (threadIds.length === 0) return false;
  return (
    store.database
      .prepare(
        `SELECT 1 FROM routine_run_threads WHERE owner_id = ?
           AND thread_id IN (${threadIds.map(() => "?").join(", ")}) LIMIT 1`,
      )
      .get(store.owner, ...threadIds) !== undefined
  );
}

// Every task of a running run, its own task marked.
export function tasksOfRunningRuns(
  store: BotStore,
): Array<{ threadId: string; runId: string; own: number }> {
  return store.database
    .prepare<[string], { threadId: string; runId: string; own: number }>(
      `SELECT l.thread_id AS threadId, l.run_id AS runId, l.thread_id = r.thread_id AS own
       FROM routine_run_threads l JOIN routine_runs r ON r.owner_id = l.owner_id AND r.id = l.run_id
       WHERE l.owner_id = ? AND r.status = 'running'`,
    )
    .all(store.owner);
}

// The run a task is part of: its own task or one created below a task in it.
export function runOfLineage(store: BotStore, threadId: string): string | null {
  return (
    store.database
      .prepare<[string, string], { run_id: string }>(
        "SELECT run_id FROM routine_run_threads WHERE owner_id = ? AND thread_id = ?",
      )
      .get(store.owner, threadId)?.run_id ?? null
  );
}

export function noteActive(store: BotStore, runId: string, at: number): void {
  store.database
    .prepare(
      `UPDATE routine_runs
       SET active_at = CASE WHEN active_at IS NULL OR failed_at IS NOT NULL THEN ? ELSE active_at END,
         failed_at = NULL, failed_request_id = NULL
       WHERE owner_id = ? AND id = ? AND status = 'running'`,
    )
    .run(at, store.owner, runId);
}

// The run's time is up: its tasks are being stopped, and it ends once they are.
export function noteTimedOut(store: BotStore, runId: string, at: number): void {
  store.database
    .prepare(
      `UPDATE routine_runs SET timed_out_at = ?
       WHERE owner_id = ? AND id = ? AND status = 'running' AND timed_out_at IS NULL`,
    )
    .run(at, store.owner, runId);
}

export function noteFailure(
  store: BotStore,
  runId: string,
  requestId: string | null,
  at: number,
): void {
  store.database
    .prepare(
      `UPDATE routine_runs SET failed_at = COALESCE(failed_at, ?),
         failed_request_id = COALESCE(?, failed_request_id)
       WHERE owner_id = ? AND id = ? AND status = 'running'`,
    )
    .run(at, requestId, store.owner, runId);
}

export function noteNotified(store: BotStore, runId: string, at: number): boolean {
  return (
    store.database
      .prepare(
        `UPDATE routine_runs SET notified_at = ?
         WHERE owner_id = ? AND id = ? AND status = 'running' AND notified_at IS NULL`,
      )
      .run(at, store.owner, runId).changes > 0
  );
}

export type Outcome = "succeeded" | "failed" | "skipped" | "timed_out";

// Ends an open run once; a failure counts towards pausing its routine unless
// it is `uncounted`. Returns the routine's failures in a row, or null when the
// run had ended already.
export function finishRun(
  store: BotStore,
  runId: string,
  outcome: Outcome,
  now: number,
  options: { error?: string; uncounted?: boolean } = {},
): number | null {
  return store.transaction(() => {
    const ended = store.database
      .prepare<[string, string | null, number, string, string], { routine_id: string }>(
        `UPDATE routine_runs SET status = ?, error = ?, finished_at = ?, retry_at = NULL
         WHERE owner_id = ? AND id = ? AND ${OPEN} RETURNING routine_id`,
      )
      .get(outcome, options.error ?? null, now, store.owner, runId);
    if (ended === undefined) return null;
    const failures =
      outcome === "succeeded"
        ? "0"
        : options.uncounted
          ? "consecutive_failures"
          : "consecutive_failures + 1";
    const routine = store.database
      .prepare<[number, string, string], { consecutive_failures: number }>(
        `UPDATE routines SET consecutive_failures = ${failures}, updated_at = ?
         WHERE owner_id = ? AND id = ? RETURNING consecutive_failures`,
      )
      .get(now, store.owner, ended.routine_id);
    pruneRuns(store, ended.routine_id);
    changed(store);
    return routine?.consecutive_failures ?? 0;
  });
}
