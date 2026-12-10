import type { ChatStart, RoutineDetail, RoutineRunSummary, RoutineSummary } from "../contract.js";
import { chatStart } from "../new-chat.js";
import type { BotStore } from "../store.js";
import { scheduleInWords } from "./describe.js";
import { RUN_TIMEOUT_MS, type TaskState } from "./scheduler.js";
import * as data from "./store.js";
import type { Routine, RoutineRun } from "./store.js";

export const ROUTINES_SHOWN_MAX = 1_000;

// Routines as the owner's pages and the terminal show them, read at one
// moment: a run's task state is what the scheduler saw last.
export function routineViews(
  store: BotStore,
  taskStateOf: (runId: string) => TaskState | undefined,
  projectNames: ReadonlyMap<string, string>,
) {
  const starts = new Map<string, ChatStart | null>();
  const startOf = (botId: string) => {
    if (!starts.has(botId)) {
      const bot = store.find(botId);
      starts.set(botId, bot === null ? null : chatStart(bot.newChat, null));
    }
    return starts.get(botId)!;
  };
  // A routine's started run over the one collecting events behind it.
  const open = new Map<string, RoutineRun>();
  for (const run of data.openRuns(store))
    if (!open.has(run.routineId) || run.status === "running" || run.startAttempts > 0)
      open.set(run.routineId, run);

  const nowOf = (run: RoutineRun | undefined): RoutineSummary["now"] => {
    if (run === undefined) return null;
    if (run.status === "queued") return "queued";
    const state = taskStateOf(run.id);
    return state === "asking" ? "waiting" : state === "pending" ? "queued" : "running";
  };

  const summary = (routine: Routine): RoutineSummary => {
    const projectId = startOf(routine.botId)?.projectId;
    return {
      id: routine.id,
      botId: routine.botId,
      name: routine.name,
      enabled: routine.enabled,
      pausedReason: routine.pausedReason,
      proposed: routine.proposedByThreadId !== null,
      schedule: scheduleInWords(routine.trigger, "en"),
      project: projectId === undefined ? null : (projectNames.get(projectId) ?? projectId),
      nextRunAt: routine.nextRunAt,
      now: nowOf(open.get(routine.id)),
    };
  };

  const runOf = (run: RoutineRun): RoutineRunSummary => ({
    id: run.id,
    status: run.status,
    skipReason: run.skipReason,
    error: run.error,
    threadId: run.threadId,
    at: run.startedAt ?? run.scheduledFor ?? run.createdAt,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
  });

  const detail = (routine: Routine): RoutineDetail => ({
    ...summary(routine),
    message: routine.message,
    model: startOf(routine.botId)?.model ?? null,
    timeLimitMinutes: RUN_TIMEOUT_MS / 60_000,
    runs: data.lastRunsOf(store, routine.id, data.RUNS_KEPT).map(runOf),
  });

  return { summary, detail };
}
