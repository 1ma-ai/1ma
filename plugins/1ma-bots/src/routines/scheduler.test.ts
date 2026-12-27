import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import { DAY_MS, HOUR_MS } from "../limits.js";
import {
  acceptEvent,
  addSample,
  count,
  countsOn,
  EVENTS_KEPT,
  EVENTS_KEPT_MS,
  EVENTS_PER_RUN,
  eventsOfRun,
  pruneEvents,
  recentEvents,
  samplesOf,
} from "./events.js";
import { routineViews } from "./views.js";
import type { RetryHandoff } from "./retry-handoff.js";
import {
  createRoutineScheduler,
  DAILY_RUNS_MAX,
  RUNNING_MAX,
  START_RETRY_MS,
  RoutineConfigurationError,
  STAGGER_MS,
  type RoutineHost,
  type RoutineTask,
  type TaskRow,
} from "./scheduler.js";
import {
  createRoutine,
  deleteRoutine,
  finishRun,
  getRoutine,
  getRun,
  pauseRoutine,
  pruneDeletedRuns,
  recordLineage,
  runOfLineage,
  runsOf,
  sealRun,
  setRoutineEnabled,
  type Routine,
} from "./store.js";

const START = Date.parse("2026-12-08T09:30:00Z");
const MINUTE = 60_000;

const row = (status: TaskRow["status"], extra: Partial<TaskRow> = {}): TaskRow => ({
  threadId: "thr_row",
  status,
  hasPendingInteraction: false,
  queuedWork: "none",
  archivedAt: null,
  ...extra,
});

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const clock = { now: START };
  const store = new BotStore(
    db,
    () => clock.now,
    INSTALLATION_OWNER,
    () => {},
  );
  const tasks = new Map<string, RoutineTask>();
  const created = new Map<string, string>();
  const calls = {
    starts: [] as Array<{ runId: string; at: number }>,
    stops: [] as Array<{ threadId: string; status: string | undefined }>,
    pushes: [] as Array<{ title: string; body: string; threadId?: string }>,
    done: [] as string[],
    handoffs: 0,
    alerts: [] as Parameters<RoutineHost["alert"]>[0][],
  };
  let nextThread = 1;
  const behaviour = {
    pausedAll: false,
    start: async (_routine: Routine, runId: string) => {
      const threadId = `thr_${nextThread++}`;
      created.set(runId, threadId);
      tasks.set(threadId, { row: row("pending", { threadId }), below: [] });
      return { threadId };
    },
    stop: async (_threadId: string) => {},
    find: async (runId: string): Promise<string | null> => created.get(runId) ?? null,
    handoff: async (): Promise<RetryHandoff> => ({ kind: "re-run" }),
  };
  const host: RoutineHost = {
    store,
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    pausedAll: async () => behaviour.pausedAll,
    start: async (routine, runId) => {
      calls.starts.push({ runId, at: clock.now });
      const { threadId } = await behaviour.start(routine, runId);
      return {
        threadId,
        settings: {
          projectId: "proj_site",
          providerId: "codex",
          model: "gpt",
          permissionMode: "auto",
        },
      };
    },
    findStarted: (runId) => behaviour.find(runId),
    task: async (threadId) => tasks.get(threadId) ?? { row: null, below: [] },
    stop: async (threadId) => {
      const run = runsOf(store, routineId()).find((each) => each.threadId === threadId);
      calls.stops.push({ threadId, status: run?.status });
      await behaviour.stop(threadId);
    },
    retryHandoff: async () => {
      calls.handoffs += 1;
      return behaviour.handoff();
    },
    alert: async (alert) => {
      calls.alerts.push(alert);
    },
    notify: async (push) => {
      calls.pushes.push(push);
    },
    markDone: (threadId) => calls.done.push(threadId),
    answer: async () => null,
    tellChats: () => {},
    tidy: () => pruneEvents(store, clock.now),
    warn: () => {},
  };
  const scheduler = createRoutineScheduler(host);
  const bot = store.create({ name: "Marketer" });
  let first: Routine | null = null;
  const routine = (cron = "0 * * * *", name = "Site check", message = "Check the site") => {
    const made = createRoutine(
      store,
      {
        botId: bot.id,
        name,
        trigger: { type: "schedule", cron, timezone: "Europe/Warsaw" },
        message,
        enabled: true,
      },
      clock.now,
    );
    first ??= made;
    return made;
  };
  const routineId = () => first!.id;
  const runs = (id = routineId()) => runsOf(store, id);
  const set = (threadId: string, task: TaskRow, below: TaskRow[] = []) =>
    tasks.set(threadId, { row: { ...task, threadId }, below });
  // The clock reaches the routine's next time, plus a little.
  const reachNext = (id = routineId(), late = 1_000) => {
    clock.now = getRoutine(store, id)!.nextRunAt! + late;
  };
  return {
    bb,
    db,
    clock,
    store,
    tasks,
    created,
    calls,
    behaviour,
    host,
    scheduler,
    bot,
    routine,
    routineId,
    runs,
    set,
    reachNext,
  };
}

type Setup = ReturnType<typeof setup>;

// The routine's first run is started and its task is working.
async function working(t: Setup) {
  t.routine();
  t.reachNext();
  await t.scheduler.sweep();
  const [run] = t.runs();
  t.set(run!.threadId!, row("active"));
  t.scheduler.noteActive(run!.threadId!);
  return run!;
}

describe("a failed turn", () => {
  it("with a retry queued by provider-retry is not run again, and a subscription limit does not pause the routine", async () => {
    const t = setup();
    const run = await working(t);
    t.behaviour.handoff = async () => ({ kind: "stand-down", reason: "a retry (limit) is queued" });
    t.set(run.threadId!, row("error"));
    await t.scheduler.noteFailed(run.threadId!, "req_1");
    for (let hour = 0; hour < 5; hour += 1) {
      t.reachNext();
      await t.scheduler.sweep();
    }
    expect(t.calls.starts).toHaveLength(1);
    expect(getRun(t.store, run.id)).toMatchObject({ status: "running", failedRequestId: "req_1" });
    expect(getRoutine(t.store, t.routineId())).toMatchObject({
      pausedReason: null,
      consecutiveFailures: 0,
    });
    expect(
      t
        .runs()
        .slice(1)
        .map((each) => each.skipReason),
    ).toEqual(Array(5).fill("previous-running"));

    t.set(run.threadId!, row("active"));
    t.scheduler.noteActive(run.threadId!);
    t.set(run.threadId!, row("idle"));
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)).toMatchObject({ status: "succeeded", failedAt: null });
    expect(t.calls.done).toEqual([run.threadId]);
    expect(t.calls.alerts).toEqual([]);
  });

  it("ends the run as failed when provider-retry is absent or declines", async () => {
    const t = setup();
    const run = await working(t);
    t.set(run.threadId!, row("error"));
    await t.scheduler.noteFailed(run.threadId!, "req_1");
    expect(getRun(t.store, run.id)).toMatchObject({ status: "failed", error: "turn-failed" });
    expect(getRoutine(t.store, t.routineId())!.consecutiveFailures).toBe(1);
  });

  it("ends the run as failed when provider-retry stays silent for 60 seconds", async () => {
    const t = setup();
    const run = await working(t);
    t.behaviour.handoff = async () => {
      throw new Error("decision.get timed out");
    };
    t.set(run.threadId!, row("error"));
    await t.scheduler.noteFailed(run.threadId!, "req_1");
    t.clock.now += 59_000;
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    t.clock.now += 1_000;
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)).toMatchObject({ status: "failed", error: "turn-failed" });
  });

  it("does not send again after an ambiguous delivery or let it block another missed slot", async () => {
    const t = setup();
    const first = t.routine("0 9 * * 1");
    const second = t.routine("0 10 * * 1", "Digest");
    t.reachNext(second.id, 2 * DAY_MS);
    const sent: string[] = [];
    t.host.alert = async ({ name }) => {
      sent.push(name);
      throw new Error("lost reply");
    };
    await t.scheduler.sweep();
    expect(t.runs(first.id)[0]?.skipReason).toBe("missed");
    expect(t.runs(second.id)[0]?.skipReason).toBe("missed");
    await createRoutineScheduler(t.host).sweep();
    expect(sent.sort()).toEqual(["Digest", "Site check"]);
  });

  it("three final failures in a row pause the routine and tell the owner once", async () => {
    const t = setup();
    const id = t.routine("*/15 * * * *").id;
    for (let round = 0; round < 3; round += 1) {
      t.reachNext(id);
      await t.scheduler.sweep();
      const open = t.runs(id).at(-1)!;
      t.set(open.threadId!, row("error"));
      await t.scheduler.noteFailed(open.threadId!, `req_${round}`);
    }
    t.clock.now += HOUR_MS;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(3);
    expect(getRoutine(t.store, id)).toMatchObject({
      pausedReason: "failures",
      nextRunAt: null,
      consecutiveFailures: 3,
    });
    expect(t.calls.alerts).toHaveLength(3);
    expect(t.calls.alerts.at(-1)?.nextRunAt).toBeNull();
    expect(t.calls.pushes).toEqual([
      expect.objectContaining({
        title: "Site check is paused",
        body: "It failed 3 times in a row.",
      }),
    ]);
  });
});

describe("a run's task", () => {
  it("still pending does not time out, and the next slot is skipped as waiting", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    await t.scheduler.sweep();
    const [run] = t.runs();
    for (let hour = 0; hour < 3; hour += 1) {
      t.reachNext();
      await t.scheduler.sweep();
    }
    expect(getRun(t.store, run!.id)!.status).toBe("running");
    expect(t.calls.stops).toEqual([]);
    expect(
      t
        .runs()
        .slice(1)
        .map((each) => [each.status, each.skipReason]),
    ).toEqual(Array(3).fill(["skipped", "previous-waiting"]));
  });

  it("whose answer could not be read ends as failed at once: what it says later is not read", async () => {
    const t = setup();
    const run = await working(t);
    t.set(run.threadId!, row("idle"));
    let reads = 0;
    t.host.answer = async () => {
      reads += 1;
      if (reads === 1) throw new Error("server unreachable");
      return "A private answer";
    };
    let told = 0;
    t.host.tellChats = () => void (told += 1);
    await t.scheduler.noteChange(run.threadId!);
    await t.scheduler.noteChange(run.threadId!);
    expect(told).toBe(1);
    await t.scheduler.sweep();
    expect(getRun(t.store, run.id)).toMatchObject({ status: "failed", error: "answer-unread" });
    expect(getRoutine(t.store, t.routineId())!.consecutiveFailures).toBe(0);
    expect(reads).toBe(1);
    expect(t.calls.done).toEqual([]);
    expect(t.calls.alerts).toHaveLength(1);
  });

  it("whose answer cannot be read holds no slot from other routines", async () => {
    const t = setup();
    for (const name of ["One", "Two"]) t.routine("0 * * * *", name);
    t.host.answer = async () => {
      throw new Error("server unreachable");
    };
    t.reachNext();
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(2);
    for (const threadId of ["thr_1", "thr_2"]) t.set(threadId, row("idle"));
    const third = t.routine("30 * * * *", "Three");
    t.reachNext(third.id);
    for (let sweep = 0; sweep < 3; sweep += 1) await t.scheduler.sweep();
    expect(t.runs(third.id)).toMatchObject([{ status: "running" }]);
  });

  it("times out 60 minutes after it became active, and ends only once its task has stopped", async () => {
    const t = setup();
    const run = await working(t);
    t.clock.now += 59 * MINUTE;
    await t.scheduler.noteChange(run.threadId!);
    expect(t.calls.stops).toEqual([]);
    t.clock.now += MINUTE;
    t.behaviour.stop = async () => {
      throw new Error("host unreachable");
    };
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    t.behaviour.stop = async () => {};
    await t.scheduler.noteChange(run.threadId!);
    t.set(run.threadId!, row("stopping"));
    await t.scheduler.noteChange(run.threadId!);
    t.reachNext();
    await t.scheduler.sweep();
    expect(t.calls.stops).toEqual([
      { threadId: run.threadId, status: "running" },
      { threadId: run.threadId, status: "running" },
    ]);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    expect(t.calls.starts).toHaveLength(1);
    t.set(run.threadId!, row("idle"));
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)).toMatchObject({ status: "timed_out", error: "timeout" });
  });

  it("out of time stops the tasks below it too, and holds the routine until they stopped", async () => {
    const t = setup();
    const run = await working(t);
    t.set(run.threadId!, row("idle"), [row("active", { threadId: "thr_child" })]);
    t.clock.now += 60 * MINUTE;
    await t.scheduler.noteChange(run.threadId!);
    expect(t.calls.stops.map(({ threadId }) => threadId)).toEqual(["thr_child"]);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    t.set(run.threadId!, row("idle", { queuedWork: "waiting" }), [
      row("idle", { threadId: "thr_child" }),
    ]);
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    t.set(run.threadId!, row("idle"), [row("idle", { threadId: "thr_child" })]);
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)).toMatchObject({ status: "timed_out" });
    expect(t.calls.done).toEqual([]);
    await createRoutineScheduler(t.host).sweep();
    expect(t.calls.alerts).toMatchObject([
      { outcome: "timed_out", scheduledFor: run.scheduledFor },
    ]);
  });

  it("a later turn does not restart its 60 minutes", async () => {
    const t = setup();
    const run = await working(t);
    t.clock.now += 40 * MINUTE;
    t.scheduler.noteActive(run.threadId!);
    t.clock.now += 20 * MINUTE;
    await t.scheduler.noteChange(run.threadId!);
    expect(t.calls.stops).toEqual([{ threadId: run.threadId, status: "running" }]);
  });

  it("still starting does not count towards its 60 minutes", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    await t.scheduler.sweep();
    const [run] = t.runs();
    t.set(run!.threadId!, row("starting"));
    await t.scheduler.noteChange(run!.threadId!);
    t.clock.now += 61 * MINUTE;
    await t.scheduler.noteChange(run!.threadId!);
    t.set(run!.threadId!, row("active"));
    await t.scheduler.noteChange(run!.threadId!);
    t.clock.now += 59 * MINUTE;
    await t.scheduler.noteChange(run!.threadId!);
    expect(t.calls.stops).toEqual([]);
    expect(getRun(t.store, run!.id)!.status).toBe("running");
  });

  it("with a question card tells the owner once and holds the routine, without a timeout", async () => {
    const t = setup();
    const run = await working(t);
    t.set(run.threadId!, row("active", { hasPendingInteraction: true }));
    await t.scheduler.noteChange(run.threadId!);
    for (let hour = 0; hour < 3; hour += 1) {
      t.reachNext();
      await t.scheduler.sweep();
    }
    expect(t.calls.pushes).toEqual([
      {
        title: "Site check waits for you",
        body: "The routine's task asks a question.",
        threadId: run.threadId,
      },
    ]);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    expect(t.calls.stops).toEqual([]);
    expect(t.calls.starts).toHaveLength(1);
  });

  it.each([
    { at: START, delivered: true },
    { at: 0, delivered: false },
  ])(
    "skips notification queries after the first attempt at $at, even across a restart",
    async ({ at, delivered }) => {
      const t = setup();
      t.clock.now = at;
      const run = (await t.scheduler.runNow(t.routine()))!;
      const threadId = run.threadId!;
      t.set(threadId, row("idle"), [row("idle", { hasPendingInteraction: true })]);
      const notify = vi.spyOn(t.host, "notify");
      if (!delivered) notify.mockRejectedValueOnce(new Error("offline"));
      const sql = vi.spyOn(t.db, "prepare");
      const notificationQueries = () =>
        sql.mock.calls.filter(([source]) =>
          /FROM routines WHERE owner_id = \? AND id =|SET notified_at/i.test(source),
        );
      await t.scheduler.noteChange(threadId);
      expect(getRun(t.store, run.id)!.notifiedAt).toBe(at);
      expect(notificationQueries()).toHaveLength(2);
      sql.mockClear();

      await t.scheduler.noteChange(threadId);
      const restarted = createRoutineScheduler(t.host);
      await restarted.sweep();
      expect(restarted.taskStateOf(run.id)).toBe("asking");
      await restarted.noteChange(threadId);
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notificationQueries()).toEqual([]);

      t.set(threadId, row("idle"));
      await restarted.noteChange(threadId);
      expect(getRun(t.store, run.id)!.status).toBe("succeeded");
      expect(t.calls.done).toEqual([threadId]);
    },
  );

  it("idle with a card open on it or below it is not done", async () => {
    const t = setup();
    const run = await working(t);
    t.set(run.threadId!, row("idle", { hasPendingInteraction: true }));
    await t.scheduler.noteChange(run.threadId!);
    t.set(run.threadId!, row("idle"), [row("idle", { hasPendingInteraction: true })]);
    await t.scheduler.noteChange(run.threadId!);
    t.set(run.threadId!, row("idle"), [row("active")]);
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)!.status).toBe("running");
    expect(t.calls.done).toEqual([]);
    t.set(run.threadId!, row("idle"), [row("idle")]);
    await t.scheduler.noteChange(run.threadId!);
    expect(getRun(t.store, run.id)!.status).toBe("succeeded");
    expect(t.calls.done).toEqual([run.threadId]);
  });

  it("of a run cut short by a restart after spawn is found again by its run id", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    t.behaviour.start = async (_routine, runId) => {
      t.created.set(runId, "thr_spawned");
      t.set("thr_spawned", row("pending"));
      return new Promise<never>(() => {});
    };
    void t.scheduler.sweep();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const restarted = createRoutineScheduler(t.host);
    await restarted.reattach();
    await restarted.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({ status: "running", threadId: "thr_spawned" });
  });

  it("created although the start call failed is taken, not started again", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    t.behaviour.start = async (_routine, runId) => {
      t.created.set(runId, "thr_spawned");
      t.set("thr_spawned", row("pending"));
      throw new Error("connection reset");
    };
    await t.scheduler.sweep();
    expect(t.runs()[0]).toMatchObject({
      status: "running",
      threadId: "thr_spawned",
      retryAt: null,
    });
    t.clock.now += 5 * MINUTE;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({ status: "running", threadId: "thr_spawned" });
  });

  it("below the run's task joins its run, whatever happens to the links later", async () => {
    const t = setup();
    const run = await working(t);
    const links = { lifecycleOwnerThreadId: null, sourceThreadId: null };
    t.scheduler.noteCreated({ id: "thr_child", parentThreadId: run.threadId, ...links }, null);
    t.scheduler.noteCreated({ id: "thr_grandchild", parentThreadId: "thr_child", ...links }, null);
    t.scheduler.noteCreated({ id: "thr_other", parentThreadId: "thr_elsewhere", ...links }, null);
    expect(runOfLineage(t.store, "thr_grandchild")).toBe(run.id);
    expect(runOfLineage(t.store, "thr_other")).toBeNull();
    t.set(run.threadId!, row("idle", { hasPendingInteraction: true }));
    await t.scheduler.noteChange("thr_grandchild");
    expect(t.calls.pushes).toHaveLength(1);
  });

  it("created after the run ended, or after a restart, still joins its lineage", async () => {
    const t = setup();
    const run = await working(t);
    const links = { lifecycleOwnerThreadId: null, sourceThreadId: null };
    finishRun(t.store, run.id, "succeeded", t.clock.now);
    t.scheduler.noteCreated({ id: "thr_later", parentThreadId: run.threadId, ...links }, null);
    expect(runOfLineage(t.store, "thr_later")).toBe(run.id);
    const restarted = createRoutineScheduler(t.host);
    restarted.noteCreated({ id: "thr_below", parentThreadId: "thr_later", ...links }, null);
    expect(runOfLineage(t.store, "thr_below")).toBe(run.id);
    expect(restarted.inLineage(["thr_elsewhere", "thr_below"])).toBe(true);
    expect(restarted.inLineage(["thr_elsewhere"])).toBe(false);
  });
});

const thread = (
  id: string,
  parentThreadId: string | null = null,
  lifecycleOwnerThreadId: string | null = null,
  sourceThreadId: string | null = null,
) => ({ id, parentThreadId, lifecycleOwnerThreadId, sourceThreadId });

describe("routine lineage", () => {
  it("starts without loading history and leaves unrelated activity and root creation query-free", async () => {
    const t = setup();
    recordLineage(t.store, "old", "run");
    const sql = vi.spyOn(t.db, "prepare");
    const scheduler = createRoutineScheduler(t.host);
    const startup = sql.mock.calls.map(([source]) => source);
    sql.mockClear();
    scheduler.noteCreated(thread("other"), null);
    scheduler.noteActive("other");
    await scheduler.noteFailed("other", null);
    await scheduler.noteChange("other");
    expect(sql).not.toHaveBeenCalled();
    scheduler.noteCreated(thread("child", "missing", "unknown", "unrelated"), null);
    expect(sql.mock.calls.length).toBeLessThanOrEqual(3);
    sql.mockClear();
    scheduler.forgetThread("other");
    expect(sql.mock.calls.length).toBeLessThanOrEqual(1);
    expect(startup.length).toBeLessThanOrEqual(1);
    for (const source of startup) expect(source).toMatch(/LIMIT 1/i);
  });

  it("follows parent, lifecycle owner, then source after pruning, even when links change", async () => {
    const t = setup();
    const run = await working(t);
    finishRun(t.store, run.id, "succeeded", t.clock.now);
    deleteRoutine(t.store, run.routineId);
    pruneDeletedRuns(t.store, t.clock.now + DAY_MS);
    expect(getRun(t.store, run.id)).toBeNull();
    recordLineage(t.store, "owner", "second");
    recordLineage(t.store, "source", "third");
    const scheduler = createRoutineScheduler(t.host);
    scheduler.noteCreated(thread("child", run.threadId, "owner", "source"), null);
    scheduler.noteCreated(thread("next", "missing", "child", "source"), null);
    scheduler.noteCreated(thread("last", null, "missing", "next"), null);
    expect(runOfLineage(t.store, "last")).toBe(run.id);

    // Replayed creation affects subsequent descendants until restart. The first
    // recorded association stays on disk.
    scheduler.noteCreated(thread("child", "owner"), null);
    scheduler.noteCreated(thread("during", "child"), null);
    expect(runOfLineage(t.store, "during")).toBe("second");
    expect(runOfLineage(t.store, "child")).toBe(run.id);
    const restarted = createRoutineScheduler(t.host);
    restarted.noteCreated(thread("after", "child"), null);
    expect(runOfLineage(t.store, "after")).toBe(run.id);
    scheduler.forgetThread("child");
    scheduler.noteCreated(thread("detached", "child"), null);
    expect(scheduler.inLineage(["child", "detached"])).toBe(false);
    expect(scheduler.inLineage(["missing", "last"])).toBe(true);
    expect(restarted.inLineage(["child"])).toBe(false);
  });

  it("keeps a failed deletion retryable and removes only this owner's link", () => {
    const t = setup();
    const other = new BotStore(t.db, t.host.now, "other", () => {});
    recordLineage(t.store, "same", "local");
    recordLineage(other, "same", "foreign");
    recordLineage(other, "theirs", "foreign");
    const scheduler = createRoutineScheduler(t.host);
    scheduler.noteCreated(thread("child", "theirs", "same"), null);
    expect(runOfLineage(t.store, "child")).toBe("local");
    expect(scheduler.inLineage(["theirs"])).toBe(false);
    t.db.pragma("query_only = ON");
    try {
      expect(() => scheduler.forgetThread("same")).toThrow();
      expect(scheduler.inLineage(["same"])).toBe(true);
    } finally {
      t.db.pragma("query_only = OFF");
    }
    scheduler.forgetThread("same");
    expect(runOfLineage(other, "same")).toBe("foreign");
    const restarted = createRoutineScheduler(t.host);
    expect(restarted.inLineage(["child"])).toBe(true);
    expect(restarted.inLineage(["same"])).toBe(false);
  });

  it("propagates read failures instead of treating ancestry as absent", () => {
    const t = setup();
    recordLineage(t.store, "known", "run");
    const scheduler = createRoutineScheduler(t.host);
    t.db.close();
    expect(() => scheduler.inLineage(["unknown"])).toThrow();
    expect(() => scheduler.noteCreated(thread("child", "unknown", "known"), null)).toThrow();
    expect(() => scheduler.inLineage(["known"])).toThrow();
  });
});

describe("starting a run", () => {
  it("is tried again only when no task was created, after 30 and 60 seconds", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    t.behaviour.start = async () => {
      throw new Error("server busy");
    };
    await t.scheduler.sweep();
    const startedAt = t.calls.starts[0]!.at;
    t.clock.now = startedAt + 29_000;
    await t.scheduler.sweep();
    t.clock.now = startedAt + 30_000;
    await t.scheduler.sweep();
    t.clock.now = startedAt + 89_000;
    await t.scheduler.sweep();
    expect(t.calls.alerts).toEqual([]);
    t.clock.now = startedAt + 90_000;
    await t.scheduler.sweep();
    t.clock.now += 10 * MINUTE;
    await t.scheduler.sweep();
    expect(t.calls.starts.map(({ at }) => at - startedAt)).toEqual([0, 30_000, 90_000]);
    expect(t.runs()[0]).toMatchObject({ status: "failed", error: "server busy" });
    await createRoutineScheduler(t.host).sweep();
    expect(t.calls.alerts).toEqual([
      {
        outcome: "failed",
        botId: t.bot.id,
        name: "Site check",
        scheduledFor: t.runs()[0]!.scheduledFor,
        nextRunAt: getRoutine(t.store, t.routineId())!.nextRunAt,
      },
    ]);
  });

  it("is not tried again once the owner paused the routine or hid its bot", async () => {
    for (const stopIt of [
      (t: Setup) => setRoutineEnabled(t.store, t.routineId(), false, t.clock.now),
      (t: Setup) => t.store.setHidden(t.bot.id, true, { kind: "owner", id: null }),
    ]) {
      const t = setup();
      t.routine();
      t.reachNext();
      t.behaviour.start = async () => {
        throw new Error("server busy");
      };
      await t.scheduler.sweep();
      stopIt(t);
      t.clock.now += 10 * MINUTE;
      await t.scheduler.sweep();
      expect(t.calls.starts).toHaveLength(1);
      expect(t.runs()[0]).toMatchObject({ status: "skipped", error: "paused" });
    }
  });

  it("asked for by the owner is not tried again once the owner paused the routine", async () => {
    const t = setup();
    const routine = t.routine();
    t.behaviour.start = async () => {
      throw new Error("server busy");
    };
    await t.scheduler.runNow(routine);
    expect(t.runs()[0]).toMatchObject({ trigger: "manual", status: "queued", startAttempts: 1 });
    setRoutineEnabled(t.store, routine.id, false, t.clock.now);
    t.clock.now += 10 * MINUTE;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({ status: "skipped", error: "paused" });
  });

  it("still counts a deleted routine's starts for a day, and its running task until it ends", async () => {
    const t = setup();
    const kept = t.routine().id;
    const gone = t.routine("0 0 1 1 *", "Report");
    const insert = t.db.prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, created_at,
         start_attempts, started_at) VALUES (?, ?, ?, 'schedule', 'succeeded', ?, 1, ?)`,
    );
    for (let index = 0; index < DAILY_RUNS_MAX - 1; index += 1)
      insert.run(
        INSTALLATION_OWNER,
        `run_old${index}`,
        gone.id,
        t.clock.now - HOUR_MS,
        t.clock.now - HOUR_MS,
      );
    await t.scheduler.runNow(gone);
    deleteRoutine(t.store, gone.id);
    t.reachNext(kept);
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs(kept).at(-1)).toMatchObject({ status: "skipped", skipReason: "daily-cap" });
  });

  it("keeps counting the running tasks of deleted routines toward two at once", async () => {
    const t = setup();
    const kept = t.routine().id;
    for (const name of ["Report", "Digest"]) {
      const routine = t.routine("0 0 1 1 *", name);
      await t.scheduler.runNow(routine);
      deleteRoutine(t.store, routine.id);
    }
    t.reachNext(kept);
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(2);
    expect(t.runs(kept)).toEqual([]);
  });

  it("is not started when the owner pauses it while its earlier start is being looked up", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    t.behaviour.start = async () => {
      throw new Error("server busy");
    };
    await t.scheduler.sweep();
    t.behaviour.find = async () => {
      setRoutineEnabled(t.store, t.routineId(), false, t.clock.now);
      return null;
    };
    t.clock.now += 10 * MINUTE;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({ status: "skipped", error: "paused" });
  });

  it("whose task could not be looked up at a restart is attached by a later sweep", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    t.behaviour.start = async (_routine, runId) => {
      t.created.set(runId, "thr_spawned");
      t.set("thr_spawned", row("pending"));
      return new Promise<never>(() => {});
    };
    void t.scheduler.sweep();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const find = t.behaviour.find;
    t.behaviour.find = async () => {
      throw new Error("host unreachable");
    };
    const restarted = createRoutineScheduler(t.host);
    await restarted.reattach();
    t.behaviour.find = find;
    await restarted.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({ status: "running", threadId: "thr_spawned" });
  });

  it("whose task could not be looked up after a failed start is looked up again without a restart", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    const start = t.behaviour.start;
    t.behaviour.start = async (routine, runId) => {
      await start(routine, runId);
      throw new Error("connection reset");
    };
    const find = t.behaviour.find;
    t.behaviour.find = async () => {
      throw new Error("host unreachable");
    };
    await t.scheduler.sweep();
    t.behaviour.find = find;
    t.clock.now += MINUTE;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({
      status: "running",
      threadId: t.created.get(t.runs()[0]!.id),
    });
  });

  it("without a project, model or permission mode pauses the routine at once", async () => {
    const t = setup();
    t.routine("0 * * * *", "Проверка сайта", "Проверь сайт");
    t.reachNext();
    t.behaviour.start = async () => {
      throw new RoutineConfigurationError("Marketer has no permission mode");
    };
    await t.scheduler.sweep();
    t.clock.now += 5 * MINUTE;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.runs()[0]).toMatchObject({
      status: "failed",
      error: "Marketer has no permission mode",
    });
    expect(getRoutine(t.store, t.routineId())).toMatchObject({
      pausedReason: "configuration",
      consecutiveFailures: 0,
    });
    expect(t.calls.pushes).toEqual([expect.objectContaining({ title: "Проверка сайта на паузе" })]);
  });

  it("after downtime gives one run for three missed slots", async () => {
    const t = setup();
    const id = t.routine().id;
    const first = getRoutine(t.store, id)!.nextRunAt!;
    t.clock.now = first + 2 * HOUR_MS + 20 * MINUTE;
    await t.scheduler.sweep();
    expect(t.runs()).toMatchObject([{ status: "running", scheduledFor: first + 2 * HOUR_MS }]);
    expect(getRoutine(t.store, id)!.nextRunAt).toBe(first + 3 * HOUR_MS);
  });

  it("after downtime longer than the catch-up window gives none", async () => {
    const t = setup();
    const id = t.routine("0 9 * * 1").id;
    t.reachNext(id, 2 * 24 * HOUR_MS);
    await t.scheduler.sweep();
    expect(t.calls.starts).toEqual([]);
    expect(t.runs()).toMatchObject([{ status: "skipped", skipReason: "missed" }]);
    await createRoutineScheduler(t.host).sweep();
    expect(t.calls.alerts).toMatchObject([
      { outcome: "missed", scheduledFor: t.runs()[0]!.scheduledFor },
    ]);
  });

  it("honors a pause during the gap between routine starts", async () => {
    const t = setup();
    t.routine();
    const next = t.routine("5 * * * *").id;
    t.reachNext(next);
    t.host.sleep = async () => {
      t.behaviour.pausedAll = true;
    };
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
    expect(t.calls.stops).toEqual([]);
    t.behaviour.pausedAll = false;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(2);
  });
  it("keeps at most two routine tasks at once, started a few seconds apart", async () => {
    const t = setup();
    const ids = [t.routine().id, t.routine("5 * * * *").id, t.routine("10 * * * *").id];
    t.reachNext(ids[2]);
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(2);
    expect(t.calls.starts[1]!.at - t.calls.starts[0]!.at).toBeGreaterThanOrEqual(STAGGER_MS);
    expect(t.runs(ids[2])).toEqual([]);
    const [done] = t.runs(ids[0]);
    t.set(done!.threadId!, row("idle"));
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(3);
  });

  it("counts a run the owner starts during the pause between starts", async () => {
    for (const earlier of [0, DAILY_RUNS_MAX - 2]) {
      const t = setup();
      const ids = [t.routine("5 * * * *").id, t.routine("10 * * * *").id];
      const manual = t.routine("0 0 1 1 *", "Report");
      const insert = t.db.prepare(
        `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, created_at,
           start_attempts, started_at) VALUES (?, ?, ?, 'schedule', 'succeeded', ?, 1, ?)`,
      );
      for (let index = 0; index < earlier; index += 1)
        insert.run(
          INSTALLATION_OWNER,
          `run_old${index}`,
          manual.id,
          t.clock.now - HOUR_MS,
          t.clock.now - HOUR_MS,
        );
      t.reachNext(ids[1]);
      const sleep = t.host.sleep;
      t.host.sleep = async (ms, signal) => {
        await t.scheduler.runNow(manual);
        await sleep(ms, signal);
      };
      await t.scheduler.sweep();
      expect(t.calls.starts).toHaveLength(2);
      expect(t.runs(ids[1])).toEqual(
        earlier === 0
          ? []
          : [expect.objectContaining({ status: "skipped", skipReason: "daily-cap" })],
      );
    }
  });

  it("stops at the daily cap", async () => {
    const t = setup();
    const id = t.routine().id;
    const insert = t.db.prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, created_at,
         start_attempts, started_at) VALUES (?, ?, ?, 'schedule', 'succeeded', ?, 1, ?)`,
    );
    for (let index = 0; index < DAILY_RUNS_MAX; index += 1)
      insert.run(
        INSTALLATION_OWNER,
        `run_old${index}`,
        id,
        t.clock.now - HOUR_MS,
        t.clock.now - HOUR_MS,
      );
    t.reachNext(id);
    await t.scheduler.sweep();
    expect(t.calls.starts).toEqual([]);
    expect(t.runs().at(-1)).toMatchObject({ status: "skipped", skipReason: "daily-cap" });
  });

  it("waits while all routines are paused", async () => {
    const t = setup();
    t.routine();
    t.reachNext();
    t.behaviour.pausedAll = true;
    await t.scheduler.sweep();
    expect(t.calls.starts).toEqual([]);
    expect(t.runs()).toEqual([]);
    t.behaviour.pausedAll = false;
    await t.scheduler.sweep();
    expect(t.calls.starts).toHaveLength(1);
  });
});

describe("event runs", () => {
  // An event routine that is live, and a way to deliver to it.
  const eventRoutine = (t: Setup, name: string, maxPerHour = 10) => {
    const made = createRoutine(
      t.store,
      {
        botId: t.bot.id,
        name,
        trigger: {
          type: "event",
          tokenHash: null,
          issuedAt: null,
          signature: { scheme: "none" },
          filter: { pick: ["body.n"] },
          maxPerHour,
          setupUntil: null,
          fullAccessConfirmed: false,
        },
        message: "Answer the lead",
        enabled: true,
      },
      t.clock.now,
    );
    let delivered = 0;
    const deliver = () => {
      delivered += 1;
      return acceptEvent(
        t.store,
        made.id,
        {
          key: `id:${made.id}-${delivered}`,
          keptMs: HOUR_MS,
          data: [["body.n", String(delivered)]],
        },
        t.clock.now,
      ).status;
    };
    const runs = () => runsOf(t.store, made.id);
    const batch = (runId: string) => eventsOfRun(t.store, runId).map(({ data }) => data[0]![1]);
    return { id: made.id, deliver, runs, batch };
  };
  const startedRuns = (t: Setup) => new Set(t.calls.starts.map(({ runId }) => runId)).size;
  const finish = (t: Setup, runId: string) => finishRun(t.store, runId, "succeeded", t.clock.now);

  it(`start at most ${RUNNING_MAX} at once; a routine left waiting keeps collecting`, async () => {
    const t = setup();
    const routines = ["A", "B", "C"].map((name) => eventRoutine(t, name));
    for (const routine of routines) expect(routine.deliver()).toBe("queued");
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(RUNNING_MAX);
    const waiting = routines.find((routine) => routine.runs()[0]!.status === "queued")!;
    expect(waiting.runs()[0]).toMatchObject({ startAttempts: 0, startedAt: null });
    expect(waiting.deliver()).toBe("folded");
    const done = routines.find((routine) => routine !== waiting)!;
    finish(t, done.runs()[0]!.id);
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(3);
    expect(waiting.batch(waiting.runs()[0]!.id)).toEqual(["1", "2"]);
  });

  it("wait while the routine's previous run works, and keep their batch while the routine is paused", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    leads.deliver();
    await t.scheduler.sweep();
    const [first] = leads.runs();
    expect(first).toMatchObject({ status: "running" });
    const threadId = first!.threadId!;
    t.tasks.set(threadId, {
      row: row("idle", { threadId, hasPendingInteraction: true }),
      below: [],
    });
    expect(leads.deliver()).toBe("queued");
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(1);
    const now = () =>
      routineViews(t.store, t.scheduler.taskStateOf, new Map(), t.clock.now).summary(
        getRoutine(t.store, leads.id)!,
      ).now;
    expect(now()).toBe("waiting");
    expect(leads.deliver()).toBe("folded");
    pauseRoutine(t.store, leads.id, "failures", t.clock.now);
    finish(t, first!.id);
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(1);
    const waiting = leads.runs().find(({ id }) => id !== first!.id)!;
    expect(waiting).toMatchObject({ status: "queued", startAttempts: 0 });
    setRoutineEnabled(t.store, leads.id, true, t.clock.now);
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(2);
    expect(leads.batch(waiting.id)).toEqual(["2", "3"]);
  });

  it("keep to the routine's hourly limit, counted from each start", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads", 2);
    for (let i = 0; i < 2; i += 1) {
      leads.deliver();
      await t.scheduler.sweep();
      finish(t, leads.runs().find(({ status }) => status === "running")!.id);
      t.clock.now += 60_000;
    }
    const firstStart = Math.min(...leads.runs().map((run) => run.startedAt!));
    leads.deliver();
    t.clock.now = firstStart + HOUR_MS - 1;
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(2);
    t.clock.now = firstStart + HOUR_MS;
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(3);
  });

  it("keep to the daily limit, counted by starts", async () => {
    const t = setup();
    const other = t.routine("0 0 1 1 *", "Yearly").id;
    const insert = t.db.prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, created_at,
         start_attempts, started_at) VALUES (?, ?, ?, 'schedule', 'succeeded', ?, 1, ?)`,
    );
    for (let i = 0; i < DAILY_RUNS_MAX - 1; i += 1)
      insert.run(
        INSTALLATION_OWNER,
        `run_${i}`,
        other,
        t.clock.now - HOUR_MS,
        t.clock.now - HOUR_MS,
      );
    const leads = eventRoutine(t, "Leads");
    leads.deliver();
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(1);
    finish(t, leads.runs()[0]!.id);
    leads.deliver();
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(1);
    expect(leads.runs().find(({ status }) => status === "queued")).toMatchObject({
      startAttempts: 0,
    });
    t.clock.now += 23 * HOUR_MS + 1;
    await t.scheduler.sweep();
    expect(startedRuns(t)).toBe(2);
  });

  it("start again after a failed start with exactly their batch; later events wait in a new run", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    const start = t.behaviour.start;
    t.behaviour.start = async () => {
      t.behaviour.start = start;
      throw new Error("provider down");
    };
    leads.deliver();
    leads.deliver();
    await t.scheduler.sweep();
    const [sealed] = leads.runs();
    expect(sealed).toMatchObject({ status: "queued", startAttempts: 1 });
    expect(leads.deliver()).toBe("queued");
    t.clock.now += START_RETRY_MS[0];
    await t.scheduler.sweep();
    expect(t.calls.starts.map(({ runId }) => runId)).toEqual([sealed!.id, sealed!.id]);
    expect(getRun(t.store, sealed!.id)).toMatchObject({ status: "running" });
    expect(leads.batch(sealed!.id)).toEqual(["1", "2"]);
    const later = leads.runs().find(({ id }) => id !== sealed!.id)!;
    expect(later).toMatchObject({ status: "queued", startAttempts: 0 });
    expect(leads.batch(later.id)).toEqual(["3"]);
  });

  it("recover a run sealed before a restart with exactly its batch", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    leads.deliver();
    leads.deliver();
    const [sealed] = leads.runs();
    expect(sealRun(t.store, sealed!.id, getRoutine(t.store, leads.id)!, t.clock.now)).toBe(
      "sealed",
    );
    expect(leads.deliver()).toBe("queued");
    const restarted = createRoutineScheduler(t.host);
    await restarted.reattach();
    t.clock.now += START_RETRY_MS[0];
    await restarted.sweep();
    expect(t.calls.starts[0]?.runId).toBe(sealed!.id);
    expect(getRun(t.store, sealed!.id)).toMatchObject({ status: "running" });
    expect(leads.batch(sealed!.id)).toEqual(["1", "2"]);
  });

  it(`keep at most ${EVENTS_KEPT} events of a routine, open runs counted`, async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    for (let run = 0; run < EVENTS_KEPT / EVENTS_PER_RUN; run += 1) {
      for (let i = 0; i < EVENTS_PER_RUN; i += 1) leads.deliver();
      await t.scheduler.sweep();
      finish(t, leads.runs().find(({ status }) => status === "running")!.id);
      t.clock.now += MINUTE;
    }
    expect(leads.deliver()).toBe("queued");
    expect(recentEvents(t.store, leads.id, EVENTS_KEPT * 2)).toHaveLength(EVENTS_KEPT);
  });

  it("end a batch still collecting after a pause longer than events are kept", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    leads.deliver();
    t.behaviour.pausedAll = true;
    t.clock.now += EVENTS_KEPT_MS;
    await t.scheduler.sweep();
    expect(leads.runs()[0]).toMatchObject({ status: "skipped", error: "expired" });
    expect(recentEvents(t.store, leads.id, 10)).toEqual([]);
  });

  it("lose each event 30 days after it came, whatever its run; the rest of a batch runs once", async () => {
    const t = setup();
    const running = eventRoutine(t, "Running");
    const sealed = eventRoutine(t, "Sealed");
    const leads = eventRoutine(t, "Leads");
    const start = t.behaviour.start;
    t.behaviour.start = async (routine, runId) => {
      if (routine.id === sealed.id) throw new Error("provider down");
      return start(routine, runId);
    };
    running.deliver();
    sealed.deliver();
    leads.deliver();
    await t.scheduler.sweep();
    const [runningRun] = running.runs();
    const [sealedRun] = sealed.runs();
    const [leadsRun] = leads.runs();
    expect(runningRun).toMatchObject({ status: "running" });
    expect(sealedRun).toMatchObject({ status: "queued", startAttempts: 1 });
    expect(leadsRun).toMatchObject({ status: "queued", startAttempts: 0 });
    t.behaviour.pausedAll = true;
    t.clock.now += EVENTS_KEPT_MS - HOUR_MS;
    expect(leads.deliver()).toBe("folded");
    t.clock.now += HOUR_MS;
    await t.scheduler.sweep();
    expect([runningRun, sealedRun, leadsRun].map((run) => leads.batch(run!.id))).toEqual([
      [],
      [],
      ["2"],
    ]);
    expect(getRun(t.store, runningRun!.id)).toMatchObject({ status: "running" });
    expect(getRun(t.store, sealedRun!.id)).toMatchObject({ status: "queued" });
    expect(getRun(t.store, leadsRun!.id)).toMatchObject({ status: "queued" });
    t.behaviour.pausedAll = false;
    await t.scheduler.sweep();
    await t.scheduler.sweep();
    expect(getRun(t.store, sealedRun!.id)).toMatchObject({ status: "skipped", error: "expired" });
    expect(getRun(t.store, leadsRun!.id)).toMatchObject({ status: "running" });
    expect(t.calls.starts.map(({ runId }) => runId)).toEqual([
      runningRun!.id,
      sealedRun!.id,
      leadsRun!.id,
    ]);
    expect(leads.batch(leadsRun!.id)).toEqual(["2"]);
  });

  it("retry a sealed batch whose older event expired with the rest of it, once", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    const start = t.behaviour.start;
    const batches: string[][] = [];
    let failing = true;
    t.behaviour.start = async (routine, runId) => {
      batches.push(leads.batch(runId));
      if (failing) throw new Error("provider down");
      return start(routine, runId);
    };
    t.behaviour.pausedAll = true;
    leads.deliver();
    t.clock.now += 10 * DAY_MS;
    expect(leads.deliver()).toBe("folded");
    t.behaviour.pausedAll = false;
    await t.scheduler.sweep();
    const [run] = leads.runs();
    expect(run).toMatchObject({ status: "queued", startAttempts: 1 });
    expect(batches).toEqual([["1", "2"]]);
    failing = false;
    t.behaviour.pausedAll = true;
    t.clock.now += EVENTS_KEPT_MS - 10 * DAY_MS;
    await t.scheduler.sweep();
    expect(leads.batch(run!.id)).toEqual(["2"]);
    t.behaviour.pausedAll = false;
    await t.scheduler.sweep();
    await t.scheduler.sweep();
    expect(batches).toEqual([["1", "2"], ["2"]]);
    expect(getRun(t.store, run!.id)).toMatchObject({ status: "running" });
    expect(leads.runs()).toHaveLength(1);
  });

  it("leave old samples, delivery ids, events and counters behind with no traffic, also while all routines are paused", async () => {
    const t = setup();
    const leads = eventRoutine(t, "Leads");
    leads.deliver();
    await t.scheduler.sweep();
    finish(t, leads.runs()[0]!.id);
    addSample(t.store, leads.id, { contentType: "", headers: {}, body: "{}" }, t.clock.now);
    count(t.store, leads.id, "filtered", t.clock.now);
    t.behaviour.pausedAll = true;
    const counted = (table: string) =>
      (t.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    t.clock.now += EVENTS_KEPT_MS + DAY_MS;
    await t.scheduler.sweep();
    expect(
      [
        "routine_events",
        "routine_event_samples",
        "routine_event_dedupe",
        "routine_event_counts",
      ].map(counted),
    ).toEqual([0, 0, 0, 0]);
    expect(samplesOf(t.store, leads.id, t.clock.now)).toEqual([]);
    expect(countsOn(t.store, leads.id, t.clock.now).filtered).toBe(0);
  });
});
