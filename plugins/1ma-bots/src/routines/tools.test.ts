import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import { fakeGh } from "./fake-gh.js";
import { gitHubApi, gitHubHooks } from "./github.js";
import { routineKeys } from "./keys.js";
import type { RoutineScheduler } from "./scheduler.js";
import { createRoutine, getRoutine, setRoutineEnabled } from "./store.js";
import { routineTools, type RoutineToolHost } from "./tools.js";

const NOW = Date.parse("2026-12-08T10:30:00Z");

function setup(mayConfirm: RoutineToolHost["mayConfirm"]) {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const store = new BotStore(
    db,
    () => NOW,
    INSTALLATION_OWNER,
    () => {},
  );
  const bot = store.create({ name: "Marketer" });
  const keys = routineKeys(() => bb.storage.experimental_directory());
  const host: RoutineToolHost = {
    store,
    now: () => NOW,
    scheduler: {} as RoutineScheduler,
    mayConfirm,
    startSettings: () => ({
      projectId: "proj_site",
      providerId: null,
      model: "gpt",
      permissionMode: "auto",
    }),
    projectName: async (projectId) => projectId,
    pausedAll: async () => false,
    ask: () => new Promise(() => {}),
    botOfThread: () => bot.id,
    keys,
    warn: () => {},
    github: gitHubHooks({
      store,
      now: () => NOW,
      keys,
      api: gitHubApi(fakeGh().run),
      warn: () => {},
      sleep: async () => {},
    }),
  };
  const tool = (name: string) => routineTools(host).find((each) => each.name === name)!;
  const ctx = { threadId: "thr_letter", projectId: "", signal: new AbortController().signal };
  return { store, bot, tool, ctx };
}

describe("routine tools outside an owner turn", () => {
  it("refuse to change a routine the owner turned on while the turn was being checked", async () => {
    let answer!: (owner: boolean) => void;
    const { store, bot, tool, ctx } = setup(() => new Promise((resolve) => (answer = resolve)));
    const routine = createRoutine(
      store,
      {
        botId: bot.id,
        name: "Weekly report",
        trigger: { type: "schedule", cron: "0 9 * * 1", timezone: "Europe/Warsaw" },
        message: "Write the weekly ads report",
        enabled: false,
        proposedByThreadId: "thr_letter",
      },
      NOW,
    );
    const update = tool("routine_update").execute(
      { routine: routine.id, message: "Spend the budget" },
      ctx,
      "tool",
    );
    setRoutineEnabled(store, routine.id, true, NOW);
    answer(false);
    await expect(update).rejects.toThrow("change a routine that is on");
    expect(getRoutine(store, routine.id)).toMatchObject({
      enabled: true,
      message: "Write the weekly ads report",
    });
  });
});
