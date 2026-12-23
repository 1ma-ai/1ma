import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vitest";
import { agentText } from "../../strings.js";
import { HOUR_MS } from "../limits.js";
import { createRoutineScheduler, type TaskRow } from "../routines/scheduler.js";
import {
  createRoutine,
  getRoutine,
  pruneDeletedRuns,
  routinesOf,
  ROUTINES_PER_BOT_MAX,
} from "../routines/store.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import {
  chatSchedules,
  type CardAction,
  type CardAt,
  type CardView,
  type ChatSchedulesHost,
  type ChatPlace,
  type ChatTask,
  type ChatTurn,
  type PartSends,
  type ScheduleChannel,
} from "./schedules.js";

const START = Date.parse("2026-12-22T10:00:00Z");
const ANN = { id: "U_ANN", name: "Ann", owner: true };
const IVAN = { id: "U_IVAN", name: "Ivan", owner: false };
const OWNER_CHAT = "D_ANN";

class Refused extends Error {}
const goes = ({ before, sent }: PartSends) => {
  before();
  sent();
};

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
    // The turn holds a chat message, whether or not it still leads to its chat.
    chatTurn: false,
    duringPost: (): void | Promise<void> => {},
    deliver: goes as (sends: PartSends) => void | Promise<void>,
  };
  const host: ChatSchedulesHost = {
    store,
    now: () => clock.now,
    policy: () => undefined,
    timezone: "Europe/Warsaw",
    chatTurn: async () => state.chatTurn,
    lastAnswer: async (threadId) => answers.get(threadId) ?? null,
    paused: () => state.paused,
    warn: (message) => warnings.push(message),
  };
  const channel: ScheduleChannel = {
    name: "slack",
    turn: async (threadId, _botId, pick) =>
      "open" in pick && !state.open ? null : (turns.get(threadId) ?? null),
    owner: () => ({ id: ANN.id, language: "en" }),
    canReply: (_place, requesterId) => known.has(requesterId),
    groupTitle: ({ threadTs }) => (threadTs === null ? null : "team"),
    post: async (_botId, to, view) => {
      const at = {
        chatId: to === "owner" ? OWNER_CHAT : to.chatId,
        messageId: String(posts.length + 1),
      };
      const post = { to: to === "owner" ? to : to.chatId, view, at };
      posts.push(post);
      try {
        await state.duringPost();
      } catch (error) {
        posts.splice(posts.indexOf(post), 1);
        throw error;
      }
      return at;
    },
    edit: async (_botId, at, view) => void edits.push({ at, view }),
    deliver: async (place, title, text, sends) => {
      await state.deliver(sends);
      delivered.push({ chatId: place.chatId, title, text });
    },
    refused: (error) => error instanceof Refused,
    failedLine: () => "It failed.",
  };
  const started = () => {
    const made = chatSchedules(host);
    made.use(channel);
    return made;
  };
  const chats = started();
  const thread: ChatPlace = {
    botId: bot.id,
    key: "thread",
    chatId: "C_TEAM",
    threadTs: "1.0",
  };
  const dm: ChatPlace = { botId: bot.id, key: "dm", chatId: OWNER_CHAT, threadTs: null };
  const says = (threadId: string, turn: Partial<ChatTurn>) =>
    turns.set(threadId, {
      id: "message 1",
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
    answer: chats.answer,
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
    restarted: started,
    warnings,
    turns,
    known,
    answers,
    statuses,
    scheduler,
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
    // What it said still reaches its conversation, past the daily clean-up.
    pruneDeletedRuns(t.store, t.clock.now + 31 * 24 * HOUR_MS);
    expect(t.chats.results(t.thread)?.text).toContain("Call Ivan now");
    await expect(t.request("thr_1", once(t.clock.now + HOUR_MS, "One more"))).rejects.toThrow();
  });
});

// A post that lands in the chat app at once and answers when told to.
const slowPost = (t: ReturnType<typeof setup>) => {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  t.state.duringPost = () => {
    t.state.duringPost = () => {};
    return promise;
  };
  return resolve;
};
const until = (done: () => boolean) => vi.waitFor(() => expect(done()).toBe(true));

describe("a request that something overtakes", () => {
  it("shows and pauses nothing once its message leads to no conversation", async () => {
    const t = setup();
    t.state.chatTurn = true;
    await expect(t.chats.visible("thr_old", t.bot.id)).rejects.toThrow(
      agentText.routines.chatUnknown,
    );
  });

  it("does not turn on once the same person wrote again meanwhile", async () => {
    const t = setup();
    t.says("thr_1", {});
    t.state.duringPost = () => void t.says("thr_1", { id: "message 2" });
    await expect(t.request("thr_1", daily())).rejects.toThrow(agentText.routines.chatMovedOn);
    expect(t.routines()).toEqual([]);
  });

  it("leaves the later request for the same task on", async () => {
    const t = setup();
    t.says("thr_1", {});
    const land = slowPost(t);
    const first = t.request("thr_1", daily());
    await until(() => t.posts.length === 1);
    expect(await t.request("thr_1", daily())).toMatchObject({ on: true });
    land();
    await expect(first).rejects.toThrow(agentText.routines.chatMovedOn);
    expect(t.routines()).toMatchObject([{ enabled: true }]);
    expect(t.button(0, "s").token).toBe("none");
    expect(await t.press(1, "s")).toBe(true);
    expect(t.routines()).toEqual([]);
  });

  it("stops a task whose button was pressed before its card was noted", async () => {
    const t = setup();
    t.says("thr_1", {});
    const land = slowPost(t);
    const asked = t.request("thr_1", daily());
    await until(() => t.posts.length === 1);
    const pressed = t.press(0, "s");
    land();
    await asked;
    expect(await pressed).toBe(true);
    expect(t.routines()).toEqual([]);
    expect(t.edits.at(-1)?.view).toMatchObject({ title: "Task stopped", buttons: [] });
  });

  // The card is out, and 1ma stops before it is noted.
  const cutOff = async (t: ReturnType<typeof setup>, task = daily()) => {
    slowPost(t);
    void t.request("thr_1", task);
    await until(() => t.posts.length === 1);
    const { at, view } = t.posts[0]!;
    const [first] = view.buttons;
    const again = t.restarted();
    const press = (where: Partial<CardAt>, action: CardAction, token: string) =>
      again.press("slack", t.bot.id, { ...at, ...where }, action, token);
    return { again, press, action: first!.action, token: first!.token };
  };
  const shownTo = (t: ReturnType<typeof setup>, index: number) => {
    const { at, view } = t.posts[index]!;
    return { at, token: view.buttons[0]!.token };
  };

  it.each([
    ["the owner's own", ANN, "Task is on"],
    ["someone else's", IVAN, "Turn on this scheduled task?"],
  ])(
    "asks the owner again about %s when 1ma stopped as its card went",
    async (_, writer, title) => {
      const t = setup();
      t.says("thr_1", { writer });
      const { again, press, action, token } = await cutOff(t);
      expect(t.posts[0]!.view.title).toBe(title);
      for (const where of [{}, { chatId: "C_ELSE" }, { messageId: "77" }])
        expect(await press(where, action, token)).toBe(false);
      expect(t.routines()).toMatchObject([{ enabled: false }]);
      await again.deliver();
      await again.deliver();
      expect(t.posts.slice(1)).toMatchObject([
        { to: "owner", view: { title: "Turn on this scheduled task?" } },
      ]);
      expect(t.posts[1]!.view.lines.map((line) => line.text)).toContain("Digest");
      expect(await press({}, action, token)).toBe(false);
      const asked = shownTo(t, 1);
      expect(await again.press("slack", t.bot.id, asked.at, "a", asked.token)).toBe(true);
      expect(t.routines()).toMatchObject([{ enabled: true }]);
    },
  );

  it("asks again until its card stands, an hour long, and then keeps the request in 1ma", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { again } = await cutOff(t);
    t.state.duringPost = () => {
      throw new Error("no answer");
    };
    await again.deliver();
    expect(t.posts).toHaveLength(1);
    t.state.duringPost = () => {};
    await again.deliver();
    expect(t.posts).toHaveLength(2);

    const late = setup();
    late.says("thr_1", {});
    const cut = await cutOff(late);
    late.state.duringPost = () => {
      throw new Error("no answer");
    };
    await cut.again.deliver();
    late.clock.now += HOUR_MS;
    await cut.again.deliver();
    late.state.duringPost = () => {};
    await cut.again.deliver();
    expect(late.posts).toHaveLength(1);
    expect(late.routines()).toMatchObject([{ enabled: false }]);
  });

  it("asks nothing again for a person removed meanwhile", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    const { again } = await cutOff(t);
    t.known.delete(IVAN.id);
    await again.deliver();
    expect(t.posts).toHaveLength(1);
    expect(t.routines()).toEqual([]);
  });

  it("goes with the person removed while its card was on its way", async () => {
    const t = setup();
    t.says("thr_1", {});
    await t.request("thr_1", daily());
    t.says("thr_1", { writer: IVAN });
    const land = slowPost(t);
    const asked = t.request("thr_1", daily({ instructions: "Write to Ivan" }));
    await until(() => t.posts.length === 2);
    t.known.delete(IVAN.id);
    t.chats.forget("slack", t.bot.id, { requesterId: IVAN.id });
    land();
    await expect(asked).rejects.toThrow(agentText.routines.chatMovedOn);
    t.known.add(IVAN.id);
    const { at } = t.posts[1]!;
    const { token } = t.posts[1]!.view.buttons[0]!;
    expect(await t.chats.press("slack", t.bot.id, at, "a", token)).toBe(false);
    expect(t.routines()).toMatchObject([{ enabled: true, message: "Write the digest" }]);
  });
});

describe("the result of a schedule asked for in a chat", () => {
  it("is what the task said when it ended, not what it said later", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", daily()))!.routine;
    t.state.paused = true;
    const run = await t.runNext(id, "News");
    t.answers.set(run, "A private answer");
    t.state.paused = false;
    await t.chats.deliver();
    expect(t.delivered.map((each) => each.text)).toEqual(["News"]);
  });

  it("stops at the part before which it was stopped, and waits at one before a pause", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", daily()))!.routine;
    let parts = 0;
    const part = ({ before, sent }: PartSends) => {
      before();
      parts += 1;
      sent();
    };
    t.state.deliver = (sends) => {
      t.state.paused = true;
      part(sends);
    };
    await t.runNext(id, "News");
    expect(parts).toBe(0);
    t.state.paused = false;
    t.state.deliver = async (sends) => {
      part(sends);
      await t.press(0, "s");
      part(sends);
    };
    await t.chats.deliver();
    expect(parts).toBe(1);
    t.state.deliver = part;
    await t.chats.deliver();
    expect(parts).toBe(1);
  });

  it("does not hold back the results after one that cannot be posted", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    await t.request("thr_1", daily());
    await t.press(0, "a");
    const { id } = t.routines()[0]!;
    t.says("thr_1", {});
    const later = { type: "schedule", cron: "30 9 * * *", timezone: "Europe/Warsaw" } as const;
    const own = (await t.request("thr_1", daily({ name: "Own", trigger: later })))!.routine.id;
    t.state.paused = true;
    await t.runNext(id, "Broken");
    await t.runNext(own, "News");
    t.state.paused = false;
    const { has } = t.known;
    t.known.has = (person) => {
      if (person === IVAN.id) throw new Error("no such chat");
      return has.call(t.known, person);
    };
    await t.chats.deliver();
    expect(t.delivered.map((each) => each.text)).toEqual(["News"]);
    expect(t.warnings).toEqual(["A scheduled task's result was not posted: no such chat"]);
  });

  it("keeps its run in its conversation, also when it was started by hand or stopped", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { routine } = (await t.request("thr_1", daily()))!;
    const other = { ...t.thread, key: "other", threadTs: "2.0" };
    t.says("thr_2", { place: other });
    await t.request("thr_2", daily());
    const byHand = (await t.scheduler.runNow(getRoutine(t.store, routine.id)!))!.threadId!;
    expect(t.chats.postsItself(byHand)).toBe(true);
    expect(t.chats.destination(byHand)).toMatchObject({ place: { chatId: "C_TEAM" } });
    expect(await t.chats.visible(byHand, t.bot.id)).toEqual(new Set([routine.id]));
    t.answers.set(byHand, "By hand");
    t.statuses.set(byHand, "idle");
    await t.scheduler.noteChange(byHand);
    await t.scheduler.noteChange(byHand);
    await t.chats.deliver();
    expect(t.delivered.map((each) => each.text)).toEqual(["By hand"]);
    expect(t.chats.postsItself(byHand)).toBe(false);

    const stopped = (await t.scheduler.runNow(getRoutine(t.store, routine.id)!))!.threadId!;
    await t.press(0, "s");
    expect(t.chats.destination(stopped)).toBeNull();
    expect(t.chats.postsItself(stopped)).toBe(true);
    expect(await t.chats.visible(stopped, t.bot.id)).toEqual(new Set());
  });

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

  it("keeps the last three for that message", async () => {
    const t = setup();
    t.says("thr_1", {});
    const { id } = (await t.request("thr_1", daily()))!.routine;
    for (const text of ["First", "Second", "Third", "Fourth"]) await t.runNext(id, text);
    const { text } = t.chats.results(t.thread)!;
    expect(["First", "Second", "Third", "Fourth"].filter((each) => text.includes(each))).toEqual([
      "Second",
      "Third",
      "Fourth",
    ]);
    expect(
      t.db.prepare("SELECT count(*) AS n FROM routine_runs WHERE chat_state = 'posted'").get(),
    ).toEqual({ n: 3 });
  });

  it("of a removed person's run goes nowhere once someone else asks for the same task", async () => {
    const t = setup();
    t.says("thr_1", { writer: IVAN });
    await t.request("thr_1", daily());
    await t.press(0, "a");
    const { id } = t.routines()[0]!;
    const run = await t.runNext(id, "Ivan's news", "active");
    expect(t.chats.destination(run)).toMatchObject({ place: { chatId: "C_TEAM" } });
    t.known.delete(IVAN.id);
    t.chats.forget("slack", t.bot.id, { requesterId: IVAN.id });
    t.says("thr_1", {});
    expect(await t.request("thr_1", daily())).toMatchObject({ on: true, routine: { id } });
    expect(t.chats.destination(run)).toBeNull();
    expect(await t.chats.visible(run, t.bot.id)).toEqual(new Set());
    t.statuses.set(run, "idle");
    await t.scheduler.noteChange(run);
    await t.scheduler.noteChange(run);
    await t.chats.deliver();
    expect(t.delivered).toEqual([]);
    await t.runNext(id, "News");
    expect(t.delivered.map((each) => each.text)).toEqual(["News"]);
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
    t.state.deliver = goes;
    await t.chats.deliver();
    expect(t.delivered.map((each) => each.text)).toEqual(["First"]);
    t.state.deliver = (sends) => {
      goes(sends);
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
    t.state.deliver = goes;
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
