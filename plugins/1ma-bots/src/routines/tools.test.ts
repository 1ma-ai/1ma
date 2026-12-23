import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { chatSchedules } from "../chat/schedules.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import { fakeGh } from "./fake-gh.js";
import { gitHubApi, gitHubHooks } from "./github.js";
import { routineKeys } from "./keys.js";
import type { RoutineScheduler } from "./scheduler.js";
import { createRoutine, getRoutine, routinesOf, setRoutineEnabled } from "./store.js";
import { coworkerRoutinesTool, routineTools, type RoutineToolHost } from "./tools.js";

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
    chats: chatSchedules({
      store,
      now: () => NOW,
      policy: () => undefined,
      timezone: "UTC",
      chatTurn: async () => false,
      lastAnswer: async () => null,
      paused: () => false,
      warn: () => {},
    }),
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
  const tool = (name: string) =>
    [...routineTools(host), coworkerRoutinesTool(host)].find((each) => each.name === name)!;
  const ctx = { threadId: "thr_letter", projectId: "", signal: new AbortController().signal };
  return { store, bot, tool, ctx, chats: host.chats };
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

describe("routine tools in a chat turn", () => {
  it("make, list and pause the conversation's routines as its writer may", async () => {
    const { store, bot, tool, ctx, chats } = setup(async () => true);
    store.bind(ctx.threadId, bot.id, { startedFromBot: false, place: "last" });
    const writer = { id: "7", name: "Ivan", owner: false };
    const posts: string[] = [];
    chats.use({
      name: "telegram",
      turn: async () => ({
        id: "message 1",
        place: { botId: bot.id, key: "k", chatId: "-1", threadTs: null },
        ownerChat: false,
        writer,
        ownWords: true,
      }),
      owner: () => ({ id: "1", language: "en" }),
      canReply: () => true,
      groupTitle: () => "Team",
      post: async (_botId, to) => {
        posts.push(to === "owner" ? to : to.chatId);
        return { chatId: "1", messageId: String(posts.length) };
      },
      edit: async () => {},
      deliver: async () => {},
      refused: () => false,
      failedLine: () => "",
    });
    const trigger = { type: "schedule", cron: "0 9 * * 1", timezone: "UTC" } as const;
    const own = createRoutine(
      store,
      { botId: bot.id, name: "Private", trigger, message: "Secret plans", enabled: true },
      NOW,
    );
    const create = {
      bot: bot.id,
      name: "Digest",
      message: "Write it",
      cron: "0 9 * * *",
      timezone: "UTC",
    };
    // 1ma counts the turn as the owner's; the chat's writer still decides.
    await tool("routine_create").execute(create, ctx, "tool");
    expect(posts).toEqual(["owner"]);
    const made = routinesOf(store, bot.id).find((each) => each.name === "Digest")!;
    expect(made.enabled).toBe(false);
    for (const name of ["routine_list", "bot_routines"]) {
      const list = String(await tool(name).execute({}, ctx, "tool"));
      expect(list).toContain("Digest");
      expect(list).not.toMatch(/Private|Secret/u);
    }
    await expect(tool("routine_pause").execute({ routine: own.id }, ctx, "tool")).rejects.toThrow();
    expect(getRoutine(store, own.id)?.enabled).toBe(true);
    writer.owner = true;
    await tool("routine_create").execute({ ...create, name: "Mine" }, ctx, "tool");
    expect(posts).toEqual(["owner", "-1"]);
    const mine = routinesOf(store, bot.id).find((each) => each.name === "Mine")!;
    expect(mine.enabled).toBe(true);
    await tool("routine_pause").execute({ routine: mine.id }, ctx, "tool");
    expect(getRoutine(store, mine.id)?.enabled).toBe(false);
  });
});
