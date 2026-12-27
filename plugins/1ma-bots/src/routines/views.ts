import type {
  ChatStart,
  RoutineDetail,
  RoutineEvents,
  RoutineRunSummary,
  RoutineSummary,
} from "../contract.js";
import { chatStart } from "../new-chat.js";
import type { BotStore } from "../store.js";
import { scheduleFormatter } from "./describe.js";
import { countsOn, eventsOfRun, recentEvents, SAMPLES_KEPT, samplesOf } from "./events.js";
import { fieldsOf, viewOf } from "./payload.js";
import { RUN_TIMEOUT_MS, type TaskState } from "./scheduler.js";
import * as data from "./store.js";
import type { Routine, RoutineRun } from "./store.js";
import { conditionsInWords, isEvent, type EventRoutine } from "./tools.js";

export const ROUTINES_SHOWN_MAX = 1_000;

// A sample's type without its parameters, which the sender may fill with anything.
const MEDIA_TYPE = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,64}$/u;
const mediaType = (header: string) => {
  const type = header.split(";", 1)[0]!.trim().toLowerCase();
  return MEDIA_TYPE.test(type) ? type : "";
};
export const EVENTS_SHOWN = 10;

// Routines as the owner's pages and the terminal show them, read at one
// moment: a run's task state is what the scheduler saw last.
export function routineViews(
  store: BotStore,
  taskStateOf: (runId: string) => TaskState | undefined,
  projectNames: ReadonlyMap<string, string>,
  now: number,
) {
  const describe = scheduleFormatter("en");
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
      schedule: describe(routine.trigger),
      project: projectId === undefined ? null : (projectNames.get(projectId) ?? projectId),
      nextRunAt: routine.nextRunAt,
      now: nowOf(open.get(routine.id)),
      onEvent: isEvent(routine),
      inSetup: isEvent(routine) && routine.trigger.filter === null,
      lastEventAt: isEvent(routine)
        ? (recentEvents(store, routine.id, 1)[0]?.receivedAt ?? null)
        : null,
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

  const eventsOf = ({ id, trigger }: EventRoutine): RoutineEvents => {
    const counts = countsOn(store, id, now);
    const byRun = new Map<string, { run: RoutineRunSummary | null; batch: number }>();
    const { signature } = trigger;
    return {
      setupUntil:
        trigger.filter === null && trigger.setupUntil !== null && trigger.setupUntil > now
          ? trigger.setupUntil
          : null,
      conditions: trigger.filter === null ? "" : conditionsInWords(trigger.filter, "en"),
      fields: (trigger.filter?.pick ?? []).map((path) =>
        path.startsWith("body.") ? path.slice(5) : path,
      ),
      maxPerHour: trigger.maxPerHour,
      addressIssuedAt: trigger.issuedAt,
      signature: signature.scheme === "standard-webhooks" ? signature.keyOrigin : signature.scheme,
      github:
        signature.scheme === "github" ? { repo: signature.repo, events: signature.events } : null,
      recent: recentEvents(store, id, EVENTS_SHOWN).map((event) => {
        let details = byRun.get(event.runId);
        if (details === undefined) {
          const run = data.getRun(store, event.runId);
          details = {
            run: run === null ? null : runOf(run),
            batch: eventsOfRun(store, event.runId).length,
          };
          byRun.set(event.runId, details);
        }
        return {
          id: event.id,
          at: event.receivedAt,
          opened: event.status === "queued",
          ...details,
        };
      }),
      today: {
        filtered: counts.filtered,
        duplicate: counts.duplicate,
        over: counts.limited + counts.dropped,
      },
      samples: samplesOf(store, id, now).map((sample) => ({
        id: sample.id,
        at: sample.receivedAt,
        contentType: mediaType(sample.contentType),
        size: Buffer.byteLength(sample.body, "utf8"),
        fields: fieldsOf(viewOf(sample.headers, sample.body, sample.contentType)).filter(
          ({ path }) => path.startsWith("body"),
        ).length,
      })),
      samplesMax: SAMPLES_KEPT,
    };
  };

  const detail = (routine: Routine): RoutineDetail => ({
    ...summary(routine),
    message: routine.message,
    model: startOf(routine.botId)?.model ?? null,
    timeLimitMinutes: RUN_TIMEOUT_MS / 60_000,
    runs: data.lastRunsOf(store, routine.id, data.RUNS_KEPT).map(runOf),
    events: isEvent(routine) ? eventsOf(routine) : null,
  });

  return { summary, detail };
}
