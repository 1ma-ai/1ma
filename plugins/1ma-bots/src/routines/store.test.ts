import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { DAY_MS, HOUR_MS } from "../limits.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import { acceptEvent, EVENTS_KEPT, recentEvents } from "./events.js";
import {
  activeRunCount,
  admission,
  pruneDeletedRuns,
  runsInLastDay,
  RUNS_KEPT,
  ROUTINES_PER_BOT_MAX,
  attachThread,
  claimRun,
  createRoutine,
  deleteRoutine,
  finishRun,
  getRoutine,
  openRunOf,
  openRuns,
  recordLineage,
  routinesOf,
  forgetLineage,
  runOfLineage,
  runsOf,
  sealRun,
  skipSlot,
  tasksOfRunningRuns,
} from "./store.js";

const NOW = Date.parse("2026-12-08T10:30:00Z");
const OWNER_ACTOR = { kind: "owner", id: null } as const;

function open() {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const storeOf = (owner: string) =>
    new BotStore(
      db,
      () => NOW,
      owner,
      () => {},
    );
  const store = storeOf(INSTALLATION_OWNER);
  const count = (table: string) =>
    (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  return { store, storeOf, count };
}

const hourly = (store: BotStore, botId: string, name = "Check") =>
  createRoutine(
    store,
    {
      botId,
      name,
      trigger: { type: "schedule", cron: "0 * * * *", timezone: "Europe/Warsaw" },
      message: "Check the site",
      enabled: true,
    },
    NOW,
  );

const NEXT = Date.parse("2026-12-08T11:00:00Z");

describe("routines kept for a bot", () => {
  it("go with the bot; a started run stays while the limits count it, its tasks while they exist", () => {
    const { store, count } = open();
    const bot = store.create({ name: "Ops" });
    const kept = store.create({ name: "Kept" });
    const routine = hourly(store, bot.id);
    hourly(store, kept.id);
    const run = claimRun(store, routine, { scheduledFor: NEXT, next: NEXT + HOUR_MS }, NEXT)!;
    expect(sealRun(store, run.id, routine, NEXT)).toBe("sealed");
    attachThread(store, run.id, "thr_run", null);
    recordLineage(store, "thr_child", run.id);

    store.remove(bot.id);

    expect(getRoutine(store, routine.id)).toBeNull();
    expect(runsOf(store, routine.id)).toMatchObject([{ id: run.id, status: "running" }]);
    expect(activeRunCount(store)).toBe(1);
    finishRun(store, run.id, "succeeded", NEXT + HOUR_MS);
    pruneDeletedRuns(store, NEXT + DAY_MS - 1);
    expect(runsInLastDay(store, NEXT + DAY_MS - 1)).toBe(1);
    pruneDeletedRuns(store, NEXT + DAY_MS);
    expect(runOfLineage(store, "thr_child")).toBe(run.id);
    expect([count("routines"), count("routine_runs"), count("routine_run_threads")]).toEqual([
      1, 0, 2,
    ]);
    forgetLineage(store, "thr_child");
    expect(runOfLineage(store, "thr_child")).toBeNull();
    expect(runOfLineage(store, "thr_run")).toBe(run.id);
  });

  it("pause while the bot is hidden and go on from their next time when shown", () => {
    const { store } = open();
    const bot = store.create({ name: "Ops" });
    const routine = hourly(store, bot.id);
    expect(routine.nextRunAt).toBe(NEXT);

    store.setHidden(bot.id, true, OWNER_ACTOR);
    expect(getRoutine(store, routine.id)).toMatchObject({
      pausedReason: "coworker-hidden",
      nextRunAt: null,
    });
    expect(hourly(store, bot.id, "Made while hidden")).toMatchObject({
      pausedReason: "coworker-hidden",
      nextRunAt: null,
    });

    store.setHidden(bot.id, false, OWNER_ACTOR);
    expect(routinesOf(store, bot.id)).toMatchObject([
      { pausedReason: null, nextRunAt: NEXT },
      { pausedReason: null, nextRunAt: NEXT },
    ]);
  });

  it(`are at most ${ROUTINES_PER_BOT_MAX} per bot`, () => {
    const { store } = open();
    const bot = store.create({ name: "Ops" });
    for (let index = 0; index < ROUTINES_PER_BOT_MAX; index += 1) hourly(store, bot.id);
    expect(() => hourly(store, bot.id)).toThrow(/20/);
  });

  it("are seen by their owner only", () => {
    const { store, storeOf } = open();
    const bot = store.create({ name: "Ops" });
    const routine = hourly(store, bot.id);
    expect(getRoutine(storeOf("usr_other"), routine.id)).toBeNull();
  });
});

function withPlan<T>(store: BotStore, read: (store: BotStore) => T) {
  const prepare = vi.spyOn(store.database, "prepare");
  const rows = read(store);
  const sql = prepare.mock.calls[0]![0];
  prepare.mockRestore();
  const plan = store.database
    .prepare<string[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...Array.from(sql.matchAll(/\?/gu), () => store.owner))
    .map(({ detail }) => detail)
    .join("\n");
  return { rows, plan };
}

describe("scheduler reads", () => {
  it("reads both open sets in creation order, including ties, without walking history", () => {
    const { store } = open();
    const add = store.database.prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, start_attempts, created_at)
       VALUES (?, ?, ?, 'event', ?, ?, ?)`,
    );
    add.run(store.owner, "collecting", "b", "queued", 0, NEXT);
    add.run(store.owner, "retry", "a", "queued", 2, NEXT);
    add.run(store.owner, "working", "b", "running", 1, NOW);
    add.run(store.owner, "done", "b", "succeeded", 1, NOW);
    add.run("other", "retry", "a", "queued", 1, NOW);
    add.run("other", "collecting", "a", "queued", 0, NOW);

    const { rows, plan } = withPlan(store, openRuns);
    expect(rows).toMatchObject([
      { id: "working", status: "running" },
      { id: "collecting", status: "queued", startAttempts: 0 },
      { id: "retry", status: "queued", startAttempts: 2 },
    ]);
    expect(plan).toContain("routine_runs_active");
    expect(plan).toContain("routine_runs_collecting");
  });

  it("looks up tasks by running run even after the routine goes away", () => {
    const { store, storeOf } = open();
    const routine = hourly(store, store.create({ name: "Ops" }).id);
    const add = store.database.prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, start_attempts, created_at)
       VALUES (?, ?, ?, 'schedule', ?, 1, ?)`,
    );
    add.run(store.owner, "z", routine.id, "queued", NOW);
    attachThread(store, "z", "parent", null);
    recordLineage(store, "child", "z");
    add.run(store.owner, "a", "second", "queued", NOW);
    attachThread(store, "a", "second", null);
    add.run(store.owner, "retry", "third", "queued", NOW);
    recordLineage(store, "starting", "retry");
    add.run(store.owner, "done", "third", "failed", NOW);
    recordLineage(store, "old", "done");
    add.run(store.owner, "unlinked", "fourth", "running", NOW);
    add.run("other", "z", routine.id, "running", NOW);
    recordLineage(storeOf("other"), "foreign", "z");
    deleteRoutine(store, routine.id);

    const { rows, plan } = withPlan(store, tasksOfRunningRuns);
    expect(rows).toEqual([
      { runId: "a", threadId: "second", own: 1 },
      { runId: "z", threadId: "parent", own: 1 },
      { runId: "z", threadId: "child", own: 0 },
    ]);
    expect(plan).toMatch(/routine_runs_active[\s\S]*routine_run_threads_by_run .*run_id=/u);
  });
});

describe("runs of a routine", () => {
  it("one sweep claims a slot; another holding the same routine gets nothing", () => {
    const { store } = open();
    const routine = hourly(store, store.create({ name: "Ops" }).id);
    const slot = { scheduledFor: NEXT, next: NEXT + HOUR_MS };
    expect(claimRun(store, routine, slot, NEXT)).not.toBeNull();
    expect(claimRun(store, routine, slot, NEXT)).toBeNull();
    expect(skipSlot(store, routine, slot, "missed", NEXT)).toBe(false);
    expect(runsOf(store, routine.id)).toHaveLength(1);
  });

  it("only one is open at a time, whatever writes it", () => {
    const { store } = open();
    const routine = hourly(store, store.create({ name: "Ops" }).id);
    claimRun(store, routine, { scheduledFor: NEXT, next: NEXT + HOUR_MS }, NEXT);
    const moved = getRoutine(store, routine.id)!;
    expect(() =>
      claimRun(store, moved, { scheduledFor: NEXT + HOUR_MS, next: NEXT + 2 * HOUR_MS }, NEXT),
    ).toThrow(/UNIQUE/);
    expect(openRunOf(store, routine.id)?.scheduledFor).toBe(NEXT);
  });

  it(`keep the last ${RUNS_KEPT}`, () => {
    const { store } = open();
    let routine = hourly(store, store.create({ name: "Ops" }).id);
    for (let index = 0; index < RUNS_KEPT + 5; index += 1) {
      const slot = routine.nextRunAt!;
      skipSlot(store, routine, { scheduledFor: slot, next: slot + HOUR_MS }, "missed", slot);
      routine = getRoutine(store, routine.id)!;
    }
    const runs = runsOf(store, routine.id);
    expect(runs).toHaveLength(RUNS_KEPT);
    expect(runs[0]!.scheduledFor).toBe(NEXT + 5 * HOUR_MS);
  });

  it("stay while what they posted in a chat waits for its next message", () => {
    const { store } = open();
    let routine = hourly(store, store.create({ name: "Ops" }).id);
    const skip = () => {
      const slot = routine.nextRunAt!;
      skipSlot(store, routine, { scheduledFor: slot, next: slot + HOUR_MS }, "missed", slot);
      routine = getRoutine(store, routine.id)!;
    };
    skip();
    store.database.prepare("UPDATE routine_runs SET chat_state = 'posted'").run();
    for (let index = 0; index < RUNS_KEPT + 5; index += 1) skip();
    const runs = runsOf(store, routine.id);
    expect(runs).toHaveLength(RUNS_KEPT + 1);
    expect(runs[0]).toMatchObject({ scheduledFor: NEXT, chatState: "posted" });
  });

  it("end once and count failures in a row", () => {
    const { store } = open();
    let routine = hourly(store, store.create({ name: "Ops" }).id);
    const runOnce = () => {
      const slot = routine.nextRunAt!;
      const run = claimRun(store, routine, { scheduledFor: slot, next: slot + HOUR_MS }, slot)!;
      routine = getRoutine(store, routine.id)!;
      return run.id;
    };
    const first = runOnce();
    expect(finishRun(store, first, "failed", NOW)).toBe(1);
    expect(finishRun(store, first, "failed", NOW)).toBeNull();
    expect(finishRun(store, runOnce(), "failed", NOW, { uncounted: true })).toBe(1);
    expect(finishRun(store, runOnce(), "timed_out", NOW)).toBe(2);
    expect(finishRun(store, runOnce(), "succeeded", NOW)).toBe(0);
  });
});

describe("routine runs open when events came", () => {
  it("trims a full history without reading other routines' runs when folding a delivery", () => {
    const { store, storeOf } = open();
    const db = store.database;
    const peer = storeOf("peer");
    const run = db.prepare(
      `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, created_at)
       VALUES (?, ?, ?, 'event', ?, ?)`,
    );
    run.run(store.owner, "working", "leads", "running", NOW);
    run.run(store.owner, "waiting", "leads", "queued", NOW);
    run.run(store.owner, "unrelated", "alerts", "queued", NOW);
    run.run(peer.owner, "pruned", "leads", "running", NOW);
    const event = db.prepare(
      `INSERT INTO routine_events (owner_id, id, routine_id, run_id, received_at, status, data)
       VALUES (?, ?, 'leads', ?, ?, 'queued', '[]')`,
    );
    event.run(store.owner, "active", "working", NOW - DAY_MS);
    event.run(store.owner, "first", "waiting", NOW - DAY_MS);
    event.run(store.owner, "oldest", "pruned", NOW);
    event.run(peer.owner, "oldest", "pruned", NOW);
    store.transaction(() => {
      for (let i = 3; i < EVENTS_KEPT; i++) {
        run.run(store.owner, `done${i}`, "leads", "succeeded", NOW);
        event.run(store.owner, `e${i}`, `done${i}`, NOW);
      }
    });

    // Observe the rows SQLite visits without depending on timing or query plan text.
    let unrelatedReads = 0;
    db.function("visit", (id: string) => {
      if (id === "unrelated") unrelatedReads++;
      return 1;
    });
    db.exec("CREATE TEMP VIEW routine_runs AS SELECT * FROM main.routine_runs WHERE visit(id)");

    const result = acceptEvent(store, "leads", { key: "next", keptMs: DAY_MS, data: [] }, NOW);
    expect(result.status).toBe("folded");
    const kept = recentEvents(store, "leads", EVENTS_KEPT + 1);
    expect(kept).toHaveLength(EVENTS_KEPT);
    expect(kept[0]).toMatchObject({ runId: "waiting", status: "folded" });
    expect(kept.slice(-3).map((e) => e.id)).toEqual(["e3", "first", "active"]);
    expect(recentEvents(peer, "leads", 1)).toMatchObject([{ id: "oldest" }]);
    expect(unrelatedReads).toBe(0);
  });

  it("are taken over as they were: one waiting to start, one working", () => {
    const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, MIGRATIONS.length - 1));
    const store = new BotStore(
      db,
      () => NOW,
      INSTALLATION_OWNER,
      () => {},
    );
    const bot = store.create({ name: "Ops" });
    const waiting = hourly(store, bot.id, "Waiting");
    const working = hourly(store, bot.id, "Working");
    // As the released version wrote them.
    const claimed = (id: string, routineId: string) =>
      db
        .prepare(
          `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, scheduled_for, created_at)
           VALUES (?, ?, ?, 'schedule', 'queued', ?, ?)`,
        )
        .run(INSTALLATION_OWNER, id, routineId, NEXT, NEXT);
    claimed("run_queued", waiting.id);
    claimed("run_running", working.id);
    attachThread(store, "run_running", "thr_working", null);

    bb.storage.migrate(db, [...MIGRATIONS]);

    expect(admission(store, getRoutine(store, working.id)!, NEXT)).toBe("routine-active");
    expect(
      acceptEvent(store, working.id, { key: "id:1", keptMs: HOUR_MS, data: [] }, NEXT),
    ).toMatchObject({ status: "queued" });
    expect(sealRun(store, "run_queued", getRoutine(store, waiting.id)!, NEXT)).toBe("sealed");
    expect(runOfLineage(store, "thr_working")).toBe("run_running");
    expect(
      runsOf(store, working.id)
        .map(({ status }) => status)
        .sort(),
    ).toEqual(["queued", "running"]);
  });
});
