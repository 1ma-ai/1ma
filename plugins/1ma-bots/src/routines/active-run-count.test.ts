import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, it, vi } from "vitest";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import { activeRunCount, finishRun } from "./store.js";

it("counts only this owner's running and retrying runs without walking finished history", () => {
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
  const add = db.prepare(
    `INSERT INTO routine_runs
       (owner_id, id, routine_id, trigger, status, start_attempts, retry_at, created_at)
     VALUES (?, ?, ?, 'event', ?, ?, ?, ?)`,
  );
  add.run(store.owner, "done", "a", "succeeded", 1, null, now);
  add.run(store.owner, "retry", "a", "queued", 2, now + 30_000, now);
  add.run(store.owner, "collecting", "a", "queued", 0, null, now);
  add.run(store.owner, "legacy", "b", "running", 0, null, now);
  add.run("other", "retry", "a", "queued", 1, null, now);

  const prepare = vi.spyOn(db, "prepare");
  expect(activeRunCount(store)).toBe(2);
  const sql = prepare.mock.calls[0]![0];
  prepare.mockRestore();

  finishRun(store, "retry", "skipped", now, { uncounted: true });
  expect(activeRunCount(store)).toBe(1);

  const plan = db
    .prepare<[string], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
    .all(store.owner);
  expect(plan.map(({ detail }) => detail).join("\n")).toMatch(/SEARCH .*routine_runs_active/u);
});
