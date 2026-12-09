import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { HOUR_MS } from "../limits.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import {
  RUNS_KEPT,
  ROUTINES_PER_BOT_MAX,
  attachThread,
  claimRun,
  createRoutine,
  finishRun,
  getRoutine,
  openRunOf,
  recordLineage,
  routinesOf,
  runOfLineage,
  runsOf,
  skipSlot,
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

describe("routines kept for a coworker", () => {
  it("go with the coworker, their runs and run tasks too", () => {
    const { store, count } = open();
    const bot = store.create({ name: "Ops" });
    const kept = store.create({ name: "Kept" });
    const routine = hourly(store, bot.id);
    hourly(store, kept.id);
    const run = claimRun(store, routine, { scheduledFor: NEXT, next: NEXT + HOUR_MS }, NEXT)!;
    attachThread(store, run.id, "thr_run", null);
    recordLineage(store, "thr_child", run.id);

    store.remove(bot.id);

    expect(getRoutine(store, routine.id)).toBeNull();
    expect(runsOf(store, routine.id)).toEqual([]);
    expect(runOfLineage(store, "thr_child")).toBeNull();
    expect([count("routines"), count("routine_runs"), count("routine_run_threads")]).toEqual([
      1, 0, 0,
    ]);
  });

  it("pause while the coworker is hidden and go on from their next time when shown", () => {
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

  it(`are at most ${ROUTINES_PER_BOT_MAX} per coworker`, () => {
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
