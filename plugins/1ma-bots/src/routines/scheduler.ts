import { tags } from "../contract.js";
import type { BotStore } from "../store.js";
import { routinePush } from "../../strings.js";
import { RETRY_DECISION_WAIT_MS, type RetryHandoff } from "./retry-handoff.js";
import { dueSlot, type DueSlot } from "./schedule.js";
import * as data from "./store.js";
import type { Routine, RoutineRun, StartSettings } from "./store.js";

export const SWEEP_MS = 15_000;
export const STAGGER_MS = 5_000;
export { DAILY_RUNS_MAX, RUNNING_MAX } from "./store.js";
export const RUN_TIMEOUT_MS = 60 * 60_000;
export const START_RETRY_MS = [30_000, 60_000] as const;
export const FAILURES_TO_PAUSE = 3;
const DUE_BATCH = 20;

export interface TaskRow {
  threadId: string;
  status: "active" | "error" | "idle" | "pending" | "starting" | "stopping";
  hasPendingInteraction: boolean;
  queuedWork: "failed" | "none" | "waiting";
  archivedAt: number | null;
}

// A run's task, and what is shown below it in its bot's tree.
export interface RoutineTask {
  row: TaskRow | null;
  below: readonly TaskRow[];
}

// The bot's settings cannot start a routine; trying again will not help.
// `full-access`: an event routine whose runs got full access after the owner
// turned it on.
export class RoutineConfigurationError extends Error {
  constructor(
    message: string,
    readonly reason: "settings" | "full-access" = "settings",
  ) {
    super(message);
  }
}

export interface ScheduleAlert {
  botId: string;
  name: string;
  outcome: "failed" | "timed_out" | "missed";
  scheduledFor: number;
  nextRunAt: number | null;
}

export interface RoutineHost {
  store: BotStore;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  pausedAll(): Promise<boolean>;
  start(routine: Routine, runId: string): Promise<{ threadId: string; settings: StartSettings }>;
  findStarted(runId: string): Promise<string | null>;
  task(threadId: string): Promise<RoutineTask>;
  stop(threadId: string): Promise<void>;
  retryHandoff(threadId: string, failedAt: number): Promise<RetryHandoff>;
  alert(alert: ScheduleAlert): Promise<void>;
  notify(push: { title: string; body: string; threadId?: string }): Promise<void>;
  markDone(threadId: string): void;
  // What the chat that asked for the run hears from its ended task; null when
  // no chat asked or there is nothing to say.
  answer(run: RoutineRun): Promise<string | null>;
  // Posts the results waiting for the chats that asked for them.
  tellChats(): void;
  // Drops what outlived its time, whatever else runs or is paused.
  tidy(): void;
  warn(message: string): void;
}

export type TaskState = "gone" | "failed" | "pending" | "asking" | "done" | "working";

// Done is the plugin's quiet test: idle, nothing queued, no question card, on
// the task and on everything below it. An idle task can still hold a card.
export function taskState({ row, below }: RoutineTask): TaskState {
  if (row === null || row.archivedAt !== null) return "gone";
  if (row.status === "error") return "failed";
  if (row.status === "pending" || row.status === "starting") return "pending";
  const all = [row, ...below];
  if (all.some((each) => each.hasPendingInteraction)) return "asking";
  return all.every((each) => each.status === "idle" && each.queuedWork === "none")
    ? "done"
    : "working";
}

const CYRILLIC = /\p{Script=Cyrillic}/gu;
const LETTER = /\p{L}/gu;

// The owner writes a routine in their own language.
export function languageOf(text: string): keyof typeof routinePush {
  const letters = text.match(LETTER)?.length ?? 0;
  const cyrillic = text.match(CYRILLIC)?.length ?? 0;
  return letters > 0 && cyrillic * 2 > letters ? "ru" : "en";
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createRoutineScheduler(host: RoutineHost) {
  const { store } = host;
  const seen = new Map<string, TaskState>();
  const chains = new Map<string, Promise<void>>();
  // The tasks of running runs, so that an event of any other task costs no
  // query. Each sweep reads them again; an event only brings a check sooner.
  const tracked = new Map<string, { runId: string; own: boolean }>();
  // Until this owner has a first link, even a deletion costs no query.
  let hasHistory =
    store.database
      .prepare("SELECT 1 FROM routine_run_threads WHERE owner_id = ? LIMIT 1")
      .get(store.owner) !== undefined;

  // A replay with a different parent changes what descendants inherit until
  // restart. SQLite keeps the first run. Remember only disagreements.
  const overrides = new Map<string, string>();
  const remember = (threadId: string, runId: string, previous: string | null) => {
    hasHistory = true;
    if (previous !== null && previous !== runId) overrides.set(threadId, runId);
    else overrides.delete(threadId);
  };

  const track = () => {
    tracked.clear();
    for (const { threadId, runId, own } of data.tasksOfRunningRuns(store))
      tracked.set(threadId, { runId, own: own === 1 });
  };

  // One reading of a run at a time; the store's compare-and-set covers the rest.
  const serial = (runId: string, work: () => Promise<void>): Promise<void> => {
    const next = (chains.get(runId) ?? Promise.resolve()).then(work).catch((error: unknown) => {
      host.warn(`routine run ${runId}: ${messageOf(error)}`);
    });
    chains.set(runId, next);
    void next.finally(() => {
      if (chains.get(runId) === next) chains.delete(runId);
    });
    return next;
  };

  const pushFor = (routine: Routine) =>
    routinePush[languageOf(`${routine.name}\n${routine.message}`)];

  const notify = async (push: { title: string; body: string; threadId?: string }) => {
    try {
      await host.notify(push);
    } catch (error) {
      host.warn(`routine push not delivered: ${messageOf(error)}`);
    }
  };

  const pause = async (
    routine: Routine,
    reason: data.PausedReason,
    why: string,
    threadId?: string,
  ) => {
    if (!data.pauseRoutine(store, routine.id, reason, host.now())) return;
    await notify({ ...pushFor(routine).paused(routine.name, why), ...(threadId && { threadId }) });
  };

  // Only the sweep or event that committed the terminal transition may send.
  const alert = async (
    routine: Routine,
    outcome: ScheduleAlert["outcome"],
    scheduledFor: number,
  ) => {
    try {
      await host.alert({
        botId: routine.botId,
        name: routine.name,
        outcome,
        scheduledFor,
        nextRunAt: routine.nextRunAt,
      });
    } catch {
      host.warn("Scheduled task alert not delivered.");
    }
  };

  const alertRun = async (run: RoutineRun, outcome: "failed" | "timed_out") => {
    if (run.trigger !== "schedule" || run.scheduledFor === null) return;
    const routine = data.getRoutine(store, run.routineId);
    if (routine !== null) await alert(routine, outcome, run.scheduledFor);
  };

  const fail = async (run: RoutineRun, outcome: "failed" | "timed_out", error: string) => {
    const failures = data.finishRun(store, run.id, outcome, host.now(), { error });
    seen.delete(run.id);
    if (failures === null) return;
    host.tellChats();
    if (failures >= FAILURES_TO_PAUSE) {
      const routine = data.getRoutine(store, run.routineId);
      if (routine === null) return;
      await pause(
        routine,
        "failures",
        pushFor(routine).failures(failures),
        run.threadId ?? undefined,
      );
    }
    await alertRun(run, outcome);
  };

  const refuse = async (run: RoutineRun, routine: Routine, error: RoutineConfigurationError) => {
    if (
      data.finishRun(store, run.id, "failed", host.now(), {
        error: error.message,
        uncounted: true,
      }) === null
    )
      return;
    host.tellChats();
    const push = pushFor(routine);
    await pause(
      routine,
      "configuration",
      error.reason === "full-access" ? push.fullAccess : push.notConfigured,
    );
    await alertRun(run, "failed");
  };

  const attach = (run: RoutineRun, threadId: string, settings: StartSettings | null) => {
    const previous = data.runOfLineage(store, threadId);
    if (!data.attachThread(store, run.id, threadId, settings)) return;
    tracked.set(threadId, { runId: run.id, own: true });
    remember(threadId, run.id, previous);
  };

  const retryWait = (attempts: number) =>
    START_RETRY_MS[Math.min(attempts, START_RETRY_MS.length) - 1]!;

  // A start that may have created its task: the task is looked up by its run
  // id before anything is started again.
  const recover = async (run: RoutineRun) => {
    const found = await host.findStarted(run.id);
    if (found !== null) attach(run, found, null);
    else if (run.startAttempts > START_RETRY_MS.length) await fail(run, "failed", "start-failed");
    else data.retryStartAt(store, run.id, host.now() + retryWait(run.startAttempts));
  };

  const startRun = async (run: RoutineRun) => {
    if (run.startAttempts > 0) {
      const found = await host.findStarted(run.id);
      if (found !== null) {
        attach(run, found, null);
        return;
      }
      if (run.startAttempts > START_RETRY_MS.length) {
        await fail(run, "failed", "start-failed");
        return;
      }
    }
    if (await host.pausedAll()) return;
    const routine = data.getRoutine(store, run.routineId);
    if (routine === null) {
      data.finishRun(store, run.id, "skipped", host.now(), { error: "deleted", uncounted: true });
      return;
    }
    if (!routine.enabled || routine.pausedReason !== null) {
      // Events already taken wait, still collecting, until the routine is on again.
      if (run.trigger === "event" && run.startAttempts === 0) return;
      data.finishRun(store, run.id, "skipped", host.now(), { error: "paused", uncounted: true });
      return;
    }
    if (run.trigger === "event" && !data.runHasEvents(store, run.id)) {
      data.finishRun(store, run.id, "skipped", host.now(), { error: "expired", uncounted: true });
      return;
    }
    // A run not started yet waits, collecting, until it is admitted.
    if (run.startAttempts === 0) {
      if (data.sealRun(store, run.id, routine, host.now()) !== "sealed") return;
    } else if (!data.noteStartAttempt(store, run.id, host.now())) return;
    const attempt = run.startAttempts + 1;
    try {
      const started = await host.start(routine, run.id);
      attach(run, started.threadId, started.settings);
    } catch (error) {
      if (error instanceof RoutineConfigurationError) {
        await refuse(run, routine, error);
        return;
      }
      host.warn(`routine ${routine.id} did not start: ${messageOf(error)}`);
      let found: string | null;
      try {
        found = await host.findStarted(run.id);
      } catch (lookup) {
        host.warn(`routine run ${run.id} not looked up: ${messageOf(lookup)}`);
        data.retryStartAt(store, run.id, host.now() + retryWait(attempt));
        return;
      }
      if (found !== null) attach(run, found, null);
      else if (attempt > START_RETRY_MS.length) await fail(run, "failed", messageOf(error));
      else data.retryStartAt(store, run.id, host.now() + retryWait(attempt));
    }
  };

  // provider-retry retries a failed turn in the same task, after a limit too:
  // the run waits for its decision and never starts the turn again itself.
  const handOff = async (run: RoutineRun, threadId: string) => {
    const now = host.now();
    const failedAt = run.failedAt ?? now;
    if (run.failedAt === null) data.noteFailure(store, run.id, null, now);
    let decision: RetryHandoff;
    try {
      decision = await host.retryHandoff(threadId, failedAt);
    } catch (error) {
      host.warn(`provider-retry decision for ${threadId} not read: ${messageOf(error)}`);
      decision = now - failedAt >= RETRY_DECISION_WAIT_MS ? { kind: "re-run" } : { kind: "wait" };
    }
    if (decision.kind === "re-run") await fail(run, "failed", "turn-failed");
  };

  const rowsOf = ({ row, below }: RoutineTask) => [...(row === null ? [] : [row]), ...below];
  const live = (each: TaskRow) => each.status !== "idle" && each.status !== "error";

  const stopAll = async (task: RoutineTask) => {
    for (const each of rowsOf(task).filter(live))
      if (each.status !== "stopping") await host.stop(each.threadId);
  };

  // A queued message on an idle task still starts a turn, which is stopped in turn.
  const settled = (task: RoutineTask) =>
    rowsOf(task).every((each) => !live(each) && each.queuedWork !== "waiting");

  const check = async (runId: string) => {
    const run = data.getRun(store, runId);
    if (run === null || run.status !== "running" || run.threadId === null) return;
    const { threadId } = run;
    const task = await host.task(threadId);
    const state = taskState(task);
    if (seen.get(run.id) !== state) store.changed(tags.routines);
    seen.set(run.id, state);
    const now = host.now();
    // A run out of time ends only once its tasks have stopped.
    if (run.timedOutAt !== null) {
      if (settled(task)) await fail(run, "timed_out", "timeout");
      else await stopAll(task);
      return;
    }
    // Its result is lost, through no fault of the routine.
    const lose = async (error: string) => {
      if (data.finishRun(store, run.id, "failed", now, { error, uncounted: true }) !== null) {
        host.tellChats();
        await alertRun(run, "failed");
      }
      seen.delete(run.id);
    };
    switch (state) {
      case "gone":
        await lose("task-gone");
        return;
      case "done": {
        let answer: string | null;
        try {
          answer = await host.answer(run);
        } catch (error) {
          // Read once: later the task may have said something to the owner alone.
          host.warn(`routine run ${run.id}: its answer was not read: ${messageOf(error)}`);
          await lose("answer-unread");
          return;
        }
        if (data.finishRun(store, run.id, "succeeded", now, { answer }) !== null) {
          host.markDone(threadId);
          host.tellChats();
        }
        seen.delete(run.id);
        return;
      }
      case "pending":
        return;
      case "failed":
        await handOff(run, threadId);
        return;
      case "asking": {
        if (run.notifiedAt !== null) return;
        const routine = data.getRoutine(store, run.routineId);
        if (routine !== null && data.noteNotified(store, run.id, now))
          await notify({ ...pushFor(routine).waiting(routine.name), threadId });
        return;
      }
      case "working":
        if (run.failedAt !== null) return;
        if (run.activeAt === null) {
          data.noteActive(store, run.id, now);
          return;
        }
        if (now - run.activeAt < RUN_TIMEOUT_MS) return;
        data.noteTimedOut(store, run.id, now);
        await stopAll(task);
    }
  };

  const checkRun = (runId: string) => serial(runId, () => check(runId));

  const startQueued = (run: RoutineRun) =>
    serial(run.id, async () => {
      const fresh = data.getRun(store, run.id);
      if (fresh?.status !== "queued") return;
      if (fresh.startAttempts > 0 && fresh.retryAt === null) {
        await recover(fresh);
        return;
      }
      if (fresh.retryAt !== null && fresh.retryAt > host.now()) return;
      await startRun(fresh);
    });

  const skipReasonFor = (open: RoutineRun): data.SkipReason =>
    open.status === "queued" || seen.get(open.id) === "pending"
      ? "previous-waiting"
      : "previous-running";

  const sweep = async (signal?: AbortSignal) => {
    try {
      host.tidy();
    } catch (error) {
      host.warn(`routine events not tidied: ${messageOf(error)}`);
    }
    // Also what a restart or a refusing chat app left.
    host.tellChats();
    const pausedAll = await host.pausedAll();
    track();
    for (const run of data.openRuns(store)) {
      if (signal?.aborted) return;
      if (run.status === "running") await checkRun(run.id);
      else if (!pausedAll) await startQueued(run);
    }
    if (pausedAll) return;
    let started = 0;
    for (const routine of data.dueRoutines(store, host.now(), DUE_BATCH)) {
      if (signal?.aborted) return;
      const now = host.now();
      let slot: DueSlot | null;
      try {
        slot = dueSlot(routine.trigger, routine.nextRunAt!, now);
      } catch (error) {
        host.warn(`routine ${routine.id} has no next time: ${messageOf(error)}`);
        await pause(routine, "configuration", pushFor(routine).badSchedule);
        continue;
      }
      if (slot === null) continue;
      const open = data.openRunOf(store, routine.id);
      if (open !== null) {
        data.skipSlot(store, routine, slot, skipReasonFor(open), now);
        continue;
      }
      if (slot.missed) {
        if (data.skipSlot(store, routine, slot, "missed", now)) {
          host.tellChats();
          await alert({ ...routine, nextRunAt: slot.next }, "missed", slot.scheduledFor);
        }
        continue;
      }
      if (started > 0 && data.activeRunCount(store) < data.RUNNING_MAX) {
        await host.sleep(STAGGER_MS, signal);
        if (signal?.aborted) return;
      }
      // Read after the pause between starts: a run the owner started meanwhile counts.
      const at = host.now();
      if (data.runsInLastDay(store, at) >= data.DAILY_RUNS_MAX) {
        if (data.skipSlot(store, routine, slot, "daily-cap", at)) host.tellChats();
        continue;
      }
      if (data.activeRunCount(store) >= data.RUNNING_MAX) continue;
      const run = data.claimRun(store, routine, slot, at);
      if (run === null) continue;
      started += 1;
      await serial(run.id, () => startRun(run));
    }
  };

  // After a restart: a start that may have created its task is looked up by
  // its run id before anything is started again.
  const reattach = async () => {
    for (const run of data.openRuns(store)) {
      if (run.status !== "queued" || run.startAttempts === 0 || run.retryAt !== null) continue;
      await serial(run.id, () => recover(run));
    }
  };

  const runOf = (threadId: string, ownOnly = false) => {
    const entry = tracked.get(threadId);
    if (entry === undefined || (ownOnly && !entry.own)) return null;
    const run = data.getRun(store, entry.runId);
    if (run?.status === "running") return run;
    tracked.delete(threadId);
    return null;
  };

  return {
    sweep,
    reattach,
    async serve(signal: AbortSignal) {
      try {
        await reattach();
      } catch (error) {
        host.warn(`routine runs not re-attached: ${messageOf(error)}`);
      }
      while (!signal.aborted) {
        try {
          await sweep(signal);
        } catch (error) {
          host.warn(`routine sweep failed: ${messageOf(error)}`);
        }
        await host.sleep(SWEEP_MS, signal);
      }
    },
    // A task created by a run, or below a task already in one.
    noteCreated(
      thread: {
        id: string;
        parentThreadId: string | null;
        lifecycleOwnerThreadId: string | null;
        sourceThreadId: string | null;
      },
      runId: string | null,
    ) {
      if (runId !== null) {
        const run = data.getRun(store, runId);
        if (run !== null && (run.status === "queued" || run.status === "running"))
          attach(run, thread.id, null);
        return;
      }
      for (const above of [
        thread.parentThreadId,
        thread.lifecycleOwnerThreadId,
        thread.sourceThreadId,
      ]) {
        if (above === null) continue;
        const inRun = overrides.get(above) ?? data.runOfLineage(store, above);
        if (inRun === null) continue;
        const previous = data.runOfLineage(store, thread.id);
        data.recordLineage(store, thread.id, inRun);
        remember(thread.id, inRun, previous);
        if (tracked.has(above)) tracked.set(thread.id, { runId: inRun, own: false });
        return;
      }
    },
    // What a running run's task did when it was last read.
    taskStateOf(runId: string): TaskState | undefined {
      return seen.get(runId);
    },
    forgetThread(threadId: string) {
      if (hasHistory) data.forgetLineage(store, threadId);
      overrides.delete(threadId);
      tracked.delete(threadId);
    },
    // Whether one of these tasks was ever a routine's or under one.
    inLineage(threadIds: readonly string[]) {
      return data.anyInLineage(store, threadIds);
    },
    // A run the owner asked for: started at once, outside the routine's times.
    async runNow(routine: Routine): Promise<RoutineRun | null> {
      const run = data.queueManualRun(store, routine.id, host.now());
      if (run === null) return null;
      await serial(run.id, () => startRun(run));
      return data.getRun(store, run.id);
    },
    noteActive(threadId: string) {
      const run = runOf(threadId, true);
      if (run !== null) data.noteActive(store, run.id, host.now());
    },
    noteFailed(threadId: string, requestId: string | null) {
      const run = runOf(threadId, true);
      if (run === null) return Promise.resolve();
      data.noteFailure(store, run.id, requestId, host.now());
      return checkRun(run.id);
    },
    // Something changed in a task of a run: it may be done, asking or failed.
    noteChange(threadId: string) {
      const run = runOf(threadId);
      return run === null ? Promise.resolve() : checkRun(run.id);
    },
  };
}

export type RoutineScheduler = ReturnType<typeof createRoutineScheduler>;
