import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { agentText } from "../../strings.js";
import { HOUR_MS } from "../limits.js";
import { createRoutineScheduler, type TaskRow } from "../routines/scheduler.js";
import { createRoutine, getRoutine, routinesOf, ROUTINES_PER_BOT_MAX } from "../routines/store.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import {
  chatSchedules,
  type CardAction,
  type CardAt,
  type CardView,
  type ChatPlace,
  type ChatTask,
  type ChatTurn,
} from "./schedules.js";

const START = Date.parse("2026-12-22T10:00:00Z");
const ANN = { id: "U_ANN", name: "Ann", owner: true };
const IVAN = { id: "U_IVAN", name: "Ivan", owner: false };
const OWNER_CHAT = "D_ANN";

class Refused extends Error {}

function setup() {
  const { bb } = createFakePluginHost({ pluginId: "1ma-bots" });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  const clock = { now: START };
  const store = new BotStore(
    db,
    () => clock.now,
    INSTALLATION_OWNER,
    () => {},
  );
  const bot = store.create({ name: "Helper" });
  const turns = new Map<string, ChatTurn>();
  const answers = new Map<string, string>();
  const statuses = new Map<string, TaskRow["status"]>();
  const known = new Set([ANN.id, IVAN.id]);
  const posts: { to: string; view: CardView; at: CardAt }[] = [];
  const edits: { at: CardAt; view: CardView }[] = [];
  const delivered: { chatId: string; title: string; text: string }[] = [];
  const warnings: string[] = [];
  const state = {
    paused: false,
    // The task's newest turn still runs.
    open: true,
    duringPost: () => {},
    deliver: (sent: () => void) => sent(),
  };
  const chats = chatSchedules({
    store,
    now: () => clock.now,
    policy: () => undefined,
    timezone: "Europe/Warsaw",
    lastAnswer: async (threadId) => answers.get(threadId) ?? null,
    paused: () => state.paused,
    warn: (message) => warnings.push(message),
  });
  chats.use({
    name: "slack",
    turn: async (threadId, _botId, pick) =>
      "open" in pick && !state.open ? null : (turns.get(threadId) ?? null),
    owner: () => ({ id: ANN.id, language: "en" }),
    canReply: (_place, requesterId) => known.has(requesterId),
    groupTitle: ({ threadTs }) => (threadTs === null ? null : "team"),
    post: async (_botId, to, view) => {
      state.duringPost();
      const at = {
        chatId: to === "owner" ? OWNER_CHAT : to.chatId,
        messageId: String(posts.length + 1),
      };
      posts.push({ to: to === "owner" ? to : to.chatId, view, at });
      return at;
    },
    edit: async (_botId, at, view) => void edits.push({ at, view }),
    deliver: async (place, title, text, sent) => {
      state.deliver(sent);
      delivered.push({ chatId: place.chatId, title, text });
    },
    refused: (error) => error instanceof Refused,
    failedLine: () => "It failed.",
  });
  const thread: ChatPlace = {
    botId: bot.id,
    key: "thread",
    chatId: "C_TEAM",
    threadTs: "1.0",
  };
  const dm: ChatPlace = { botId: bot.id, key: "dm", chatId: OWNER_CHAT, threadTs: null };
  const says = (threadId: string, turn: Partial<ChatTurn>) =>
    turns.set(threadId, {
      place: thread,
      ownerChat: false,
      writer: ANN,
      ownWords: true,
      ...turn,
    });
  let starts = 0;
  const scheduler = createRoutineScheduler({
    store,
    now: () => clock.now,
    pausedAll: async () => false,
    start: async () => {
      const threadId = `thr_run${(starts += 1)}`;
      store.bind(threadId, bot.id, { startedFromBot: false, place: "last" });
      return {
        threadId,
        settings: { projectId: "p", providerId: "codex", model: "m", permissionMode: "auto" },
      };
    },
    sleep: async () => {},
    findStarted: async () => null,
    task: async (threadId) => ({
      row: {
        threadId,
        status: statuses.get(threadId) ?? "pending",
        queuedWork: "none",
        hasPendingInteraction: false,
        archivedAt: null,
      },
      below: [],
    }),
    stop: async () => {},
    retryHandoff: async () => ({ kind: "re-run" }),
    alert: async () => {},
    notify: async () => {},
    markDone: () => {},
    tellChats: () => void chats.deliver(),
    tidy: () => {},
    warn: (message) => warnings.push(message),
  });
  // The routine's next run starts and its task ends with `answer`.
  const runNext = async (id: string, answer: string, status: TaskRow["status"] = "idle") => {
    const threadId = `thr_run${starts + 1}`;
    answers.set(threadId, answer);
    clock.now = getRoutine(store, id)!.nextRunAt!;
    await scheduler.sweep();
    statuses.set(threadId, status);
    await scheduler.noteChange(threadId);
    await scheduler.noteChange(threadId);
    await chats.deliver();
    return threadId;
  };
  const button = (index: number, action: CardAction) => {
    const { at, view } = posts[index]!;
    const shown = edits.findLast((edit) => edit.at.messageId === at.messageId)?.view ?? view;
    return { at, token: shown.buttons.find((each) => each.action === action)?.token ?? "none" };
  };
  const press = (index: number, action: CardAction) => {
    const { at, token } = button(index, action);
    return chats.press("slack", bot.id, at, action, token);
  };
  return {
    db,
    clock,
    store,
    bot,
    chats,
    turns,
    known,
    posts,
    edits,
    delivered,
    state,
    thread,
    dm,
    says,
    runNext,
    button,
    press,
    routines: () => routinesOf(store, bot.id),
    request: (threadId: string, task: ChatTask) => chats.request(threadId, bot.id, task),
  };
}

const daily = (extra: Partial<ChatTask> = {}): ChatTask => ({
  name: "Digest",
  trigger: { type: "schedule", cron: "0 9 * * *", timezone: "Europe/Warsaw" },
  instructions: "Write the digest",
  ...extra,
});
const once = (at: number, name = "Call Ivan"): ChatTask => ({
  name,
  trigger: { type: "once", runAt: at, timezone: "Europe/Warsaw" },
  instructions: "Remind to call Ivan",
});

describe("a schedule asked for in a chat", () => {
  it("is on at once for the owner, with a card that stops it", async () => {
    const t = setup();
    t.says("thr_1", {});
    expect(await t.request("thr_1", daily())).toMatchObject({ on: true });
    expect(t.routines()).toMatchObject([{ name: "Digest", enabled: true }]);
    expect(t.posts).toMatchObject([
      {
        to: "C_TEAM",
        view: {
          title: "Task is on",
          lines: [{ text: "Digest", bold: true }, { text: "Every day at 09:00" }],
          buttons: [{ text: "Stop", action: "s" }],
        },
      },
    ]);
    expect(await t.press(0, "s")).toBe(true);
    expect(t.routines()).toEqual([]);
    expect(t.edits.at(-1)?.view).toMatchObject({ title: "Task stopped", buttons: [] });
    expect(await t.press(0, "s")).toBe(false);
  });

  it("waits for the owner in their private chat when someone else asks", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    expect(await t.request("thr_1", daily())).toMatchObject({ on: false });
    expect(t.routines()).toMatchObject([{ enabled: false }]);
    expect(t.posts).toHaveLength(1);
    expect(t.posts[0]).toMatchObject({ to: "owner" });
    const shown = t.posts[0]!.view.lines.map((line) => line.text).join("\n");
    expect(shown).toContain("Ivan");
    expect(shown).toContain("team");
    expect(shown).toContain("Write the digest");
    // Another message, or the same button elsewhere, turns nothing on.
    const { at, token } = t.button(0, "a");
    expect(await t.chats.press("slack", t.bot.id, { ...at, chatId: "C_TEAM" }, "a", token)).toBe(
      false,
    );
    expect(t.routines()).toMatchObject([{ enabled: false }]);
    expect(await t.press(0, "a")).toBe(true);
    expect(t.routines()).toMatchObject([{ enabled: true }]);
    expect(await t.press(0, "s")).toBe(true);
    expect(t.routines()).toEqual([]);
  });

  it("leaves nothing behind when the owner declines", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    await t.request("thr_1", daily());
    expect(await t.press(0, "d")).toBe(true);
    expect(t.routines()).toEqual([]);
    expect(t.edits.at(-1)?.view).toMatchObject({ title: "Declined", buttons: [] });
  });

  it("asks the owner when their message also carried others' words", async () => {
    const t = setup();
    t.says("thr_1", { ownWords: false });
    expect(await t.request("thr_1", daily())).toMatchObject({ on: false });
    expect(t.posts[0]).toMatchObject({ to: "owner" });
    expect(t.routines()).toMatchObject([{ enabled: false }]);
  });

  it("stays an ordinary proposal when several people wrote the turn", async () => {
    const t = setup();
    t.says("thr_1", { writer: null });
    expect(await t.request("thr_1", daily())).toBeNull();
    expect(await t.request("thr_none", daily())).toBeNull();
    expect(t.routines()).toEqual([]);
  });

  it("does not turn on when someone else writes while the card goes out", async () => {
    const t = setup();
    t.says("thr_1", {});
    t.state.duringPost = () => {
      t.state.open = false;
    };
    await expect(t.request("thr_1", daily())).rejects.toThrow(agentText.routines.chatMovedOn);
    expect(t.routines()).toEqual([]);
    expect(t.edits.at(-1)?.view.buttons).toEqual([]);
  });

  it("does not turn on without its card", async () => {
    const t = setup();
    t.says("thr_1", {});
    t.state.duringPost = () => {
      throw new Refused("no");
    };
    await expect(t.request("thr_1", daily())).rejects.toThrow("no");
    t.says("thr_1", { writer: IVAN });
    await expect(t.request("thr_1", daily())).rejects.toThrow("no");
    expect(t.routines()).toEqual([]);
  });

  it("changes the task of the same name in that conversation, and keeps it when declined", async () => {
    const t = setup();
    t.says("thr_1", {});
    await t.request("thr_1", daily());
    t.says("thr_1", { writer: IVAN });
    const later = daily({ trigger: { type: "schedule", cron: "0 11 * * *", timezone: "UTC" } });
    expect(await t.request("thr_1", later)).toMatchObject({ on: false });
    expect(t.routines()).toMatchObject([{ enabled: true, trigger: { cron: "0 9 * * *" } }]);
    await t.press(1, "d");
    expect(t.routines()).toMatchObject([{ enabled: true, trigger: { cron: "0 9 * * *" } }]);
    await t.request("thr_1", later);
    await t.press(2, "a");
    expect(t.routines()).toMatchObject([{ enabled: true, trigger: { cron: "0 11 * * *" } }]);
    // Elsewhere the same name is another task.
    t.says("thr_2", { place: t.dm, ownerChat: true });
    await t.request("thr_2", daily());
    expect(t.routines()).toHaveLength(2);
  });

  it("shows and pauses only its own conversation's tasks, all of them for the owner in private", async () => {
    const t = setup();
    t.says("thr_1", {});
    const asked = (await t.request("thr_1", daily()))!.routine.id;
    const own = createRoutine(
      t.store,
      {
        botId: t.bot.id,
        name: "Private",
        message: "x",
        trigger: { type: "schedule", cron: "0 9 * * *", timezone: "UTC" },
        enabled: true,
      },
      START,
    ).id;
    expect(await t.chats.visible("thr_1", t.bot.id)).toEqual(new Set([asked]));
    t.says("thr_2", { place: { ...t.thread, key: "other", threadTs: "2.0" } });
    expect(await t.chats.visible("thr_2", t.bot.id)).toEqual(new Set());
    t.says("thr_3", { place: t.dm, ownerChat: true });
    expect(await t.chats.visible("thr_3", t.bot.id)).toEqual(new Set([asked, own]));
    expect(await t.chats.visible("thr_1ma", t.bot.id)).toBeNull();
  });

  it("makes room for a new reminder by dropping the oldest one that ran", async () => {
    const t = setup();
    t.says("thr_1", {});
    const first = (await t.request("thr_1", once(START + HOUR_MS)))!.routine.id;
    await t.runNext(first, "Call Ivan now");
    for (let index = 1; index < ROUTINES_PER_BOT_MAX; index += 1) {
      const { name, trigger, instructions: message } = daily({ name: `Task ${index}` });
      createRoutine(t.store, { botId: t.bot.id, name, trigger, message, enabled: true }, START);
    }
    expect(t.routines()).toHaveLength(ROUTINES_PER_BOT_MAX);
    await t.request("thr_1", once(t.clock.now + HOUR_MS, "Next"));
    expect(t.routines().map((routine) => routine.id)).not.toContain(first);
    await expect(t.request("thr_1", once(t.clock.now + HOUR_MS, "One more"))).rejects.toThrow();
  });
});

describe("the result of a schedule asked for in a chat", () => {
  it("goes to that conversation once, and to its task with the next message", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", once(START + HOUR_MS)))!.routine;
    const run = await t.runNext(id, "Call Ivan now");
    await t.chats.deliver();
    expect(t.delivered).toEqual([{ chatId: "C_TEAM", title: "Call Ivan", text: "Call Ivan now" }]);
    expect(t.chats.destination(run)).toBeNull();
    expect(t.chats.results(t.dm)).toBeNull();
    const results = t.chats.results(t.thread)!;
    expect(results.text).toContain("Call Ivan now");
    results.handed();
    expect(t.chats.results(t.thread)).toBeNull();
  });

  it("says when a run failed and says nothing when there is no news", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", daily()))!.routine;
    await t.runNext(id, "[quiet]");
    expect(t.delivered).toEqual([]);
    await t.runNext(id, "half", "error");
    expect(t.delivered).toEqual([{ chatId: "C_TEAM", title: "Digest", text: "It failed." }]);
  });

  it("goes nowhere once the person who asked has no access", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    await t.request("thr_1", daily());
    await t.press(0, "a");
    const { id } = t.routines()[0]!;
    t.known.delete(IVAN.id);
    await t.runNext(id, "News");
    expect(t.delivered).toEqual([]);
    t.chats.forget("slack", t.bot.id, { requesterId: IVAN.id });
    expect(t.routines()).toMatchObject([{ enabled: false }]);
  });

  it("drops a removed person's waiting request", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    await t.request("thr_1", daily());
    t.chats.forget("slack", t.bot.id, { requesterId: IVAN.id });
    expect(t.routines()).toEqual([]);
    expect(await t.press(0, "a")).toBe(false);
  });

  it("is tried again after a refusal for an hour, never after a part went", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", daily()))!.routine;
    t.state.deliver = () => {
      throw new Refused("later");
    };
    await t.runNext(id, "First");
    t.state.deliver = (sent) => sent();
    await t.chats.deliver();
    expect(t.delivered.map((each) => each.text)).toEqual(["First"]);
    t.state.deliver = (sent) => {
      sent();
      throw new Refused("cut");
    };
    await t.runNext(id, "Second");
    t.state.deliver = () => {
      throw new Error("no answer");
    };
    await t.runNext(id, "Third");
    t.state.deliver = () => {
      throw new Refused("later");
    };
    await t.runNext(id, "Fourth");
    t.clock.now += HOUR_MS;
    t.state.deliver = (sent) => sent();
    await t.chats.deliver();
    expect(t.delivered.map((each) => each.text)).toEqual(["First"]);
  });

  it("waits while the chats are paused", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", daily()))!.routine;
    t.state.paused = true;
    await t.runNext(id, "News");
    expect(t.delivered).toEqual([]);
    t.state.paused = false;
    await t.chats.deliver();
    expect(t.delivered).toHaveLength(1);
  });
});
