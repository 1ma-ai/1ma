import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import * as events from "./events.js";
import * as data from "./store.js";
import { routineViews } from "./views.js";

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  const now = Date.parse("2026-12-08T10:30:00Z");
  const store = new BotStore(
    db,
    () => now,
    INSTALLATION_OWNER,
    () => {},
  );
  const routine = data.createRoutine(
    store,
    {
      botId: store.create({ name: "Ops" }).id,
      name: "Check",
      message: "Check the site",
      enabled: true,
      trigger: {
        type: "event",
        tokenHash: null,
        issuedAt: null,
        signature: { scheme: "none" },
        filter: { pick: ["body.n"] },
        maxPerHour: 30,
        setupUntil: null,
        fullAccessConfirmed: false,
      },
    },
    now,
  );
  const { detail } = routineViews(store, () => undefined, new Map(), now);
  const add = db.prepare(
    `INSERT INTO routine_events (owner_id, id, routine_id, run_id, received_at, status, data)
     VALUES (?, ?, ?, ?, ?, ?, '[]')`,
  );
  const addRun = db.prepare(
    `INSERT INTO routine_runs (owner_id, id, routine_id, trigger, status, created_at)
     VALUES (?, ?, ?, 'event', 'running', ?)`,
  );
  return {
    db,
    store,
    id: routine.id,
    now,
    addRun,
    add,
    recent: () => detail(routine).events!.recent,
  };
}

it("reads each run and batch once per detail, even when only its events remain", () => {
  const { store, id, now, addRun, add, recent } = setup();
  addRun.run("other", "gone", id, now);
  add.run("other", "a", id, "gone", now, "queued");
  add.run(store.owner, "a", id, "gone", now - 1, "folded");
  add.run(store.owner, "b", id, "gone", now - 1, "folded");
  addRun.run(store.owner, "live", id, now);
  add.run(store.owner, "c", id, "live", now, "queued");
  add.run(store.owner, "d", id, "live", now, "folded");

  using runs = vi.spyOn(data, "getRun");
  using batches = vi.spyOn(events, "eventsOfRun");
  expect(recent()).toMatchObject([
    { id: "d", opened: false, run: { status: "running" }, batch: 2 },
    { id: "c", opened: true, run: { status: "running" }, batch: 2 },
    { id: "b", opened: false, run: null, batch: 2 },
    { id: "a", opened: false, run: null, batch: 2 },
  ]);
  data.finishRun(store, "live", "succeeded", now);
  expect(recent()[0]?.run?.status).toBe("succeeded");
  for (const reads of [runs, batches])
    expect(reads.mock.calls.map(([, runId]) => runId)).toEqual(["live", "gone", "live", "gone"]);
});

it("reads the entire batch once, including malformed data outside the ten recent events", () => {
  const { db, store, id, now, addRun, add, recent } = setup();
  addRun.run(store.owner, "full", id, now);
  for (let i = 0; i < 20; i++)
    add.run(store.owner, String(i), id, "full", now, i === 0 ? "queued" : "folded");

  using batches = vi.spyOn(events, "eventsOfRun");
  const shown = recent();
  expect(shown).toHaveLength(10);
  expect(shown[0]).toMatchObject({ id: "19", opened: false, batch: 20 });
  db.prepare("UPDATE routine_events SET data = '{' WHERE id = '0'").run();
  expect(recent).toThrow(SyntaxError);
  expect(batches).toHaveBeenCalledTimes(2);
});
