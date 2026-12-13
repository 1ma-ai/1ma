import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { telegramAgentText, telegramText } from "../../strings.js";
import { BotsError } from "../errors.js";
import { handoffStore } from "../integration-keys.js";
import { BotStore, INSTALLATION_OWNER, MIGRATIONS } from "../store.js";
import type { Fetch, TelegramMessage, TelegramUpdate, TelegramUser } from "./api.js";
import { createTelegram, SENDS_PER_HOUR, STALE_DM_MS, TELEGRAM_HANDOFF_FOLDER } from "./service.js";
import { TelegramStore } from "./store.js";
import { inputHash, type TurnRequest } from "./turns.js";

const PLUGIN = "1ma-bots";
const ROOT = "/storage/thr_a";
const BASE = "http://telegram.test";
const TOKEN = "123456789:AAHmarkerTokenValue_abcdefghijklmnopqrst";
const BOT_USER: TelegramUser = {
  id: 777,
  is_bot: true,
  first_name: "Notifier",
  username: "notifier_bot",
};
const OWNER: TelegramUser = { id: 1001, is_bot: false, first_name: "Kira", language_code: "ru" };
const STRANGER: TelegramUser = { id: 2002, is_bot: false, first_name: "Eve", language_code: "en" };

interface Call {
  token: string;
  method: string;
  params: Record<string, unknown>;
}

interface Failure {
  status: number;
  description?: string;
  retryAfter?: number;
}

// Telegram's Bot API as far as the plugin uses it: getUpdates returns every
// update from the offset on and waits while there is none.
function botApi() {
  const calls: Call[] = [];
  const pending = new Map<string, TelegramUpdate[]>();
  const failures = new Map<string, (Failure | "network")[]>();
  const results = new Map<string, (params: Record<string, unknown>) => unknown>([
    ["getMe", () => BOT_USER],
  ]);
  let wake: (() => void)[] = [];
  let waiting = 0;
  const respond = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const fetch: Fetch = async (url, init) => {
    const match = /\/bot([^/]+)\/(\w+)$/u.exec(url);
    if (match === null) throw new Error(`unexpected address ${url}`);
    const [, token, method] = match as unknown as [string, string, string];
    let params: Record<string, unknown> = {};
    if (init.body instanceof FormData) {
      for (const [name, value] of init.body.entries())
        params[name] = typeof value === "string" ? value : await value.text();
    } else if (typeof init.body === "string") params = JSON.parse(init.body) as typeof params;
    calls.push({ token, method, params });
    const failure = failures.get(method)?.shift();
    if (failure === "network") throw new TypeError("fetch failed");
    if (failure !== undefined)
      return respond(
        {
          ok: false,
          error_code: failure.status,
          description: failure.description ?? "Bad Request",
          ...(failure.retryAfter !== undefined && {
            parameters: { retry_after: failure.retryAfter },
          }),
        },
        failure.status,
      );
    if (method === "getUpdates") {
      const offset = typeof params.offset === "number" ? params.offset : 0;
      for (;;) {
        const ready = (pending.get(token) ?? []).filter((update) => update.update_id >= offset);
        if (ready.length > 0) return respond({ ok: true, result: ready });
        waiting += 1;
        try {
          await new Promise<void>((resolve, reject) => {
            const signal = init.signal;
            if (signal?.aborted) reject(new DOMException("aborted", "AbortError"));
            signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
            wake.push(resolve);
          });
        } finally {
          waiting -= 1;
        }
      }
    }
    const result = results.get(method);
    return respond({ ok: true, result: result ? result(params) : true });
  };
  return {
    calls,
    fetch,
    results,
    fail: (method: string, failure: Failure | "network") =>
      failures.set(method, [...(failures.get(method) ?? []), failure]),
    push: (token: string, ...updates: TelegramUpdate[]) => {
      pending.set(token, [...(pending.get(token) ?? []), ...updates]);
      const woken = wake;
      wake = [];
      for (const resolve of woken) resolve();
    },
    get waiting() {
      return waiting;
    },
    sent: (method = "sendMessage") => calls.filter((call) => call.method === method),
  };
}

function database() {
  const { bb } = createFakePluginHost({ pluginId: PLUGIN });
  const db = bb.storage.database();
  bb.storage.migrate(db, [...MIGRATIONS]);
  return db;
}

function setup(options: { db?: Database.Database; api?: ReturnType<typeof botApi> } = {}) {
  const db = options.db ?? database();
  const api = options.api ?? botApi();
  const files = new Map<string, string>();
  const warnings: string[] = [];
  const said: string[] = [];
  const sleeps: number[] = [];
  const owners = new Map<string, string>([["thr_a", "bot_a"]]);
  const open = new Set<string>();
  const sentToThreads: { threadId: string; message: string }[] = [];
  const started: { botId: string; message: string; title: string; threadId: string }[] = [];
  const turns = new Map<string, TurnRequest[] | null>();
  const state = {
    now: Date.UTC(2026, 11, 13, 12),
    owner: true,
    startFails: 0,
    sendFails: 0,
    startRefusal: null as BotsError | null,
    missing: [] as string[],
    duringOpen: null as (() => void) | null,
  };
  const handoffs = handoffStore(db);
  const telegram = createTelegram({
    db,
    pluginId: PLUGIN,
    now: () => state.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      await new Promise((resolve) => setTimeout(resolve, 1));
    },
    fetch: api.fetch,
    apiBase: BASE,
    warn: (message) => warnings.push(message),
    botOfThread: (threadId) => owners.get(threadId) ?? null,
    requireBot: (threadId) => {
      const botId = owners.get(threadId);
      if (botId === undefined) throw new Error("This task does not belong to a coworker.");
      return botId;
    },
    botName: (botId) => (botId === "bot_a" ? "Notifier" : "Writer"),
    botRole: () => "sends reports",
    mayConfirm: async () => state.owner,
    storage: async () => ({ hostId: "host_1", root: ROOT }),
    joinPath: (root, relative) => `${root}/${relative}`,
    readFile: async ({ path }) => files.get(path) ?? null,
    removeFile: async ({ path }) => {
      files.delete(path);
    },
    handoffs,
    threadOpen: async (threadId) => {
      state.duringOpen?.();
      return open.has(threadId);
    },
    sendToThread: async (threadId, message) => {
      if (state.sendFails > 0) {
        state.sendFails -= 1;
        throw new Error("bb is busy");
      }
      sentToThreads.push({ threadId, message });
    },
    missingStart: () => state.missing,
    startThread: async (botId, message, title) => {
      if (state.startRefusal !== null) throw state.startRefusal;
      if (state.startFails > 0) {
        state.startFails -= 1;
        throw new Error("bb is busy");
      }
      const threadId = `thr_t${started.length + 1}`;
      started.push({ botId, message, title, threadId });
      owners.set(threadId, botId);
      open.add(threadId);
      return threadId;
    },
    lastTurnRequests: async (threadId) => turns.get(threadId) ?? null,
  });
  const tool = (name: string) => telegram.tools.find((each) => each.name === name)!;
  const call = async (name: string, input: unknown = {}, threadId = "thr_a") => {
    const parsed = tool(name).parameters.safeParse(input);
    if (!parsed.success) throw new Error(parsed.error.message);
    try {
      const answer = await tool(name).execute(parsed.data, { threadId });
      said.push(answer);
      return JSON.parse(answer) as Record<string, string>;
    } catch (error) {
      said.push(String(error));
      throw error;
    }
  };
  const serving = new AbortController();
  const served = telegram.serve(serving.signal);
  stops.push(async () => {
    serving.abort();
    await served;
  });

  let nextUpdate = 1;
  let nextMessage = 1;
  const message = (from: TelegramUser, body: string, extra: Partial<TelegramMessage> = {}) => ({
    update_id: nextUpdate++,
    message: {
      message_id: nextMessage++,
      date: Math.floor(state.now / 1000),
      chat: { id: from.id, type: "private" as const },
      from,
      text: body,
      ...extra,
    },
  });
  // Waits until the bot polled past the update, so it was handled or skipped.
  const handled = async (update: { update_id: number }, token = TOKEN) =>
    vi.waitFor(
      () =>
        expect(
          api.calls.some(
            (each) =>
              each.method === "getUpdates" &&
              each.token === token &&
              (each.params.offset as number) > update.update_id,
          ),
        ).toBe(true),
      { timeout: 3000, interval: 5 },
    );
  const deliver = async (...updates: TelegramUpdate[]) => {
    api.push(TOKEN, ...updates);
    await handled(updates.at(-1)!);
  };
  const connect = async (token = TOKEN, threadId = "thr_a") => {
    const { file } = await call("coworker_telegram_connect", {}, threadId);
    files.set(file!, `TELEGRAM_BOT_TOKEN='${token}'\n`);
    return call("coworker_telegram_finish", {}, threadId);
  };
  const pair = async (threadId = "thr_a") => {
    const { pairCode } = await connect(TOKEN, threadId);
    await deliver(message(OWNER, pairCode!));
  };
  const telegramTurn = (threadId: string, ...messages: string[]): TurnRequest[] =>
    messages.map((text) => ({
      originPluginId: PLUGIN,
      groups: [[{ type: "text", text }]],
    }));
  const leaks = () =>
    [...said, ...warnings, ...sentToThreads.map((each) => each.message)].filter((line) =>
      line.includes("AAHmarker"),
    );
  return {
    db,
    api,
    files,
    warnings,
    said,
    sleeps,
    owners,
    open,
    sentToThreads,
    started,
    turns,
    state,
    handoffs,
    telegram,
    call,
    serving,
    served,
    message,
    handled,
    deliver,
    connect,
    pair,
    telegramTurn,
    leaks,
  };
}

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

const botRow = (db: Database.Database) =>
  db.prepare("SELECT * FROM telegram_bots WHERE bot_id = 'bot_a'").get() as
    | Record<string, unknown>
    | undefined;
const formFiles = (files: Map<string, string>) =>
  [...files.keys()].filter((path) => path.startsWith(`${ROOT}/${TELEGRAM_HANDOFF_FOLDER}/`));

describe("connecting a Telegram bot", () => {
  it("checks the token, keeps it from the task, removes the form and returns a pair code", async () => {
    const t = setup();
    const { file } = await t.call("coworker_telegram_connect");
    expect(file!.startsWith(`${ROOT}/${TELEGRAM_HANDOFF_FOLDER}/`)).toBe(true);
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    const result = await t.call("coworker_telegram_finish");
    expect(result).toMatchObject({ username: "notifier_bot" });
    expect(result.pairCode).toMatch(/^pair \d{6}$/u);
    expect(botRow(t.db)).toMatchObject({ token: TOKEN, state: "waiting_for_pair" });
    expect(t.files.size).toBe(0);
    expect(t.api.sent("deleteWebhook")[0]?.params).toEqual({ drop_pending_updates: true });
    expect(t.api.sent("setMyCommands").map((each) => each.params.language_code)).toEqual([
      undefined,
      "ru",
    ]);
    await vi.waitFor(() => expect(t.api.sent("getUpdates").length).toBeGreaterThan(0));
    expect(t.leaks()).toEqual([]);
    expect(t.warnings.join("\n")).not.toContain(result.pairCode);
  });

  it("saves nothing when Telegram refuses the token, and never repeats it", async () => {
    const t = setup();
    t.api.fail("getMe", { status: 401, description: `Unauthorized for ${TOKEN}` });
    await expect(t.connect()).rejects.toThrow(telegramAgentText.rejected);
    t.api.fail("getMe", "network");
    await expect(t.connect()).rejects.toThrow(telegramAgentText.unreachable);
    t.api.fail("deleteWebhook", { status: 500 });
    await expect(t.connect()).rejects.toThrow(telegramAgentText.unreachable);
    expect(botRow(t.db)).toBeUndefined();
    expect(formFiles(t.files)).toEqual([]);
    expect(t.leaks()).toEqual([]);
  });

  it("refuses a value that is not a bot token without calling Telegram", async () => {
    const t = setup();
    await expect(t.connect("not-a-token")).rejects.toThrow(telegramAgentText.badToken);
    expect(t.api.calls).toEqual([]);
    expect(formFiles(t.files)).toEqual([]);
  });

  it("works only in a turn the owner wrote in 1ma", async () => {
    const t = setup();
    const { file } = await t.call("coworker_telegram_connect");
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    t.state.owner = false;
    await expect(t.call("coworker_telegram_finish")).rejects.toThrow(/Only the owner/u);
    await expect(t.call("coworker_telegram_connect")).rejects.toThrow(/Only the owner/u);
    expect(botRow(t.db)).toBeUndefined();
    expect(formFiles(t.files)).toEqual([]);
  });

  it("is not set up while the coworker's New tasks miss a setting", async () => {
    const t = setup();
    t.state.missing = ["project"];
    await expect(t.call("coworker_telegram_connect")).rejects.toThrow(
      telegramAgentText.notConfigured(["project"]),
    );
    t.state.missing = [];
    const { file } = await t.call("coworker_telegram_connect");
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    t.state.missing = ["model"];
    await expect(t.call("coworker_telegram_finish")).rejects.toThrow(
      telegramAgentText.notConfigured(["model"]),
    );
    expect(botRow(t.db)).toBeUndefined();
    expect(formFiles(t.files)).toEqual([]);
  });

  it("removes the form as soon as it is read, before Telegram answers", async () => {
    const t = setup();
    const { file } = await t.call("coworker_telegram_connect");
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    t.api.results.set("getMe", () => {
      expect(formFiles(t.files)).toEqual([]);
      return BOT_USER;
    });
    await t.call("coworker_telegram_finish");
    expect(t.api.sent("getMe").length).toBe(1);
  });

  it("keeps the form until the secure form wrote it", async () => {
    const t = setup();
    const { file } = await t.call("coworker_telegram_connect");
    await expect(t.call("coworker_telegram_finish")).rejects.toThrow(telegramAgentText.notWritten);
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    await expect(t.call("coworker_telegram_finish")).resolves.toMatchObject({
      username: "notifier_bot",
    });
  });

  it("does not take a key form, and leaves it for coworker_key_store", async () => {
    const t = setup();
    t.handoffs.replace("thr_a", {
      purpose: "key",
      botId: "bot_a",
      projectId: "proj_a",
      names: ["KEY_X"],
      file: { hostId: "host_1", path: `${ROOT}/keys/form.env` },
    });
    await expect(t.call("coworker_telegram_finish")).rejects.toThrow(telegramAgentText.noHandoff);
    expect(botRow(t.db)).toBeUndefined();
    expect(t.handoffs.take("thr_a", "key")?.names).toEqual(["KEY_X"]);
  });

  it("refuses a bot that serves another coworker", async () => {
    const t = setup();
    t.owners.set("thr_b", "bot_b");
    await t.connect(TOKEN, "thr_b");
    await expect(t.connect()).rejects.toThrow(telegramAgentText.takenBy("Writer"));
    expect(botRow(t.db)).toBeUndefined();
  });

  it("shows the pair code only to a turn the owner wrote", async () => {
    const t = setup();
    const { pairCode } = await t.connect();
    expect(await t.call("coworker_telegram_status")).toMatchObject({
      state: "waiting_for_pair",
      pairCode,
    });
    t.state.owner = false;
    expect(await t.call("coworker_telegram_status")).not.toHaveProperty("pairCode");
  });

  it("disconnects: stops polling and forgets the token", async () => {
    const t = setup();
    await t.connect();
    await vi.waitFor(() => expect(t.api.waiting).toBe(1));
    await t.call("coworker_telegram_disconnect");
    expect(botRow(t.db)).toBeUndefined();
    expect(t.api.waiting).toBe(0);
  });
});

describe("pairing", () => {
  it("makes the first person who sends the code the owner", async () => {
    const t = setup();
    const { pairCode } = await t.connect();
    await t.deliver(t.message(OWNER, pairCode!));
    expect(botRow(t.db)).toMatchObject({ state: "connected", owner_tg_id: OWNER.id });
    expect(t.api.sent().at(-1)?.params).toMatchObject({
      chat_id: OWNER.id,
      text: telegramText.ru.paired("Notifier"),
    });
    await t.deliver(t.message(STRANGER, pairCode!));
    expect(botRow(t.db)).toMatchObject({ owner_tg_id: OWNER.id });
    expect(t.api.sent().length).toBe(1);
    expect(t.started).toEqual([]);
  });

  it("locks after five wrong codes", async () => {
    const t = setup();
    const { pairCode } = await t.connect();
    const wrong = pairCode === "pair 000000" ? "pair 111111" : "pair 000000";
    for (let attempt = 0; attempt < 5; attempt += 1) await t.deliver(t.message(STRANGER, wrong));
    expect(t.api.sent().map((each) => each.params.text)).toEqual(
      Array(5).fill(telegramText.en.wrongCode),
    );
    await t.deliver(t.message(STRANGER, wrong), t.message(OWNER, pairCode!));
    expect(t.api.sent().length).toBe(5);
    expect(botRow(t.db)).toMatchObject({ state: "waiting_for_pair", owner_tg_id: null });
  });

  it("refuses a code older than an hour", async () => {
    const t = setup();
    const { pairCode } = await t.connect();
    t.state.now += 60 * 60 * 1000;
    await t.deliver(t.message(OWNER, pairCode!));
    expect(botRow(t.db)).toMatchObject({ owner_tg_id: null });
    expect(t.api.sent()[0]?.params.text).toBe(telegramText.ru.wrongCode);
  });

  it("does not take the code from a group", async () => {
    const t = setup();
    const { pairCode } = await t.connect();
    await t.deliver(t.message(OWNER, pairCode!, { chat: { id: -500, type: "group" } }));
    expect(botRow(t.db)).toMatchObject({ owner_tg_id: null });
    expect(t.api.sent("leaveChat").length).toBe(1);
    expect(t.api.sent()).toEqual([]);
  });

  it("says once an hour that the bot is not set up", async () => {
    const t = setup();
    await t.connect();
    await t.deliver(t.message(STRANGER, "hi"), t.message(STRANGER, "hello?"));
    expect(t.api.sent().map((each) => each.params.text)).toEqual([telegramText.en.notSetUp]);
  });
});

describe("messages from Telegram", () => {
  it("turns the owner's messages into one task of the coworker", async () => {
    const t = setup();
    await t.pair();
    const first = t.message(OWNER, "Draft the weekly report");
    await t.deliver(first);
    expect(t.started).toEqual([
      {
        botId: "bot_a",
        threadId: "thr_t1",
        title: "Telegram: Draft the weekly report",
        message: `${telegramAgentText.fromOwner("Kira", first.message.message_id)}\nDraft the weekly report`,
      },
    ]);
    await t.deliver(t.message(OWNER, "And add the numbers"));
    expect(t.started.length).toBe(1);
    expect(t.sentToThreads.map((each) => each.threadId)).toEqual(["thr_t1"]);
    expect(t.api.sent("sendChatAction").length).toBe(2);
  });

  it("ignores everyone but the owner, other bots and old messages", async () => {
    const t = setup();
    await t.pair();
    const old = Math.floor((t.state.now - STALE_DM_MS - 1000) / 1000);
    await t.deliver(
      t.message(STRANGER, "do this"),
      t.message({ ...OWNER, is_bot: true }, "bot says"),
      t.message(OWNER, "yesterday's", { date: old }),
      t.message(OWNER, "", { text: undefined }),
    );
    expect(t.started).toEqual([]);
    expect(t.api.sent().length).toBe(1);
  });

  it("handles an update Telegram gives twice once", async () => {
    const t = setup();
    await t.pair();
    const update = t.message(OWNER, "once");
    await t.deliver(update, update);
    expect(t.started.length).toBe(1);
    expect(t.sentToThreads).toEqual([]);
    const help = t.message(OWNER, "/help");
    await t.deliver(help, help);
    expect(
      t.api
        .sent()
        .filter((each) => each.params.text === telegramText.ru.help("Notifier", "sends reports"))
        .length,
    ).toBe(1);
  });

  it("keeps a message through any number of failures and delivers it once", async () => {
    const t = setup();
    await t.pair();
    t.state.startFails = 1;
    await t.deliver(t.message(OWNER, "retried"));
    expect(t.started.map((each) => each.title)).toEqual(["Telegram: retried"]);
    t.state.sendFails = 6;
    const held = t.message(OWNER, "held");
    await t.deliver(held);
    expect(t.warnings.filter((line) => line.includes(`update ${held.update_id}`)).length).toBe(1);
    await t.deliver(t.message(OWNER, "next"));
    expect(t.sentToThreads.map((each) => each.message.split("\n").at(-1))).toEqual([
      "held",
      "next",
    ]);
  });

  it("skips a message no retry can start, and tells the owner", async () => {
    const t = setup();
    await t.pair();
    t.api.calls.splice(0);
    t.state.startRefusal = new BotsError("invalid", "no project");
    const refused = t.message(OWNER, "refused");
    await t.deliver(refused);
    expect(t.warnings.filter((line) => line.includes(`update ${refused.update_id}`)).length).toBe(
      1,
    );
    expect(t.api.sent().map((each) => each.params.text)).toEqual([telegramText.ru.taskFailed]);
    t.state.startRefusal = null;
    await t.deliver(t.message(OWNER, "next"));
    expect(t.started.map((each) => each.title)).toEqual(["Telegram: next"]);
  });

  it("does not hand a message to a task twice when Telegram gives it again after a restart", async () => {
    const t = setup();
    await t.pair();
    const first = t.message(OWNER, "once");
    await t.deliver(first);
    await t.deliver({ ...first, update_id: first.update_id + 50 });
    expect(t.started.length).toBe(1);
    expect(t.sentToThreads).toEqual([]);
  });

  it("does not write into a task that moved to another coworker while it was checked", async () => {
    const t = setup();
    await t.pair();
    await t.deliver(t.message(OWNER, "first"));
    t.state.duringOpen = () => t.owners.set("thr_t1", "bot_b");
    await t.deliver(t.message(OWNER, "second"));
    expect(t.sentToThreads).toEqual([]);
    expect(t.started.map((each) => each.threadId)).toEqual(["thr_t1", "thr_t2"]);
  });

  it("starts a new conversation on /new and explains itself on /help", async () => {
    const t = setup();
    await t.pair();
    await t.deliver(t.message(OWNER, "first"));
    await t.deliver(t.message(OWNER, "/new"));
    expect(t.api.sent("setMessageReaction").length).toBe(1);
    await t.deliver(t.message(OWNER, "second"));
    await t.deliver(t.message(OWNER, "/new third"));
    expect(t.started.map((each) => each.title)).toEqual([
      "Telegram: first",
      "Telegram: second",
      "Telegram: third",
    ]);
    await t.deliver(t.message(OWNER, "/help@notifier_bot"));
    expect(t.api.sent().at(-1)?.params.text).toBe(
      telegramText.ru.help("Notifier", "sends reports"),
    );
    await t.deliver(t.message(OWNER, "/help@someone_else_bot"));
    expect(t.sentToThreads.at(-1)?.message).toContain("/help@someone_else_bot");
  });

  it("does not reuse a task that moved to another coworker or was archived", async () => {
    const t = setup();
    await t.pair();
    await t.deliver(t.message(OWNER, "first"));
    t.owners.set("thr_t1", "bot_b");
    await t.deliver(t.message(OWNER, "second"));
    t.open.delete("thr_t2");
    await t.deliver(t.message(OWNER, "third"));
    expect(t.started.map((each) => each.threadId)).toEqual(["thr_t1", "thr_t2", "thr_t3"]);
    expect(t.sentToThreads).toEqual([]);
  });

  it("leaves groups", async () => {
    const t = setup();
    await t.pair();
    const group = { id: -500, type: "supergroup" as const };
    const added = t.message(OWNER, "added");
    await t.deliver(t.message(OWNER, "hi", { chat: group }), {
      update_id: added.update_id,
      my_chat_member: { chat: group, from: OWNER, new_chat_member: { status: "member" } },
    });
    expect(t.api.sent("leaveChat").map((each) => each.params.chat_id)).toEqual([-500, -500]);
    expect(t.started).toEqual([]);
  });
});

describe("polling", () => {
  it("keeps its place in Telegram's queue across a restart", async () => {
    const db = database();
    const api = botApi();
    const first = setup({ db, api });
    await first.pair();
    const update = first.message(OWNER, "before the restart");
    await first.deliver(update);
    await stops.shift()!();
    const before = api.sent("getUpdates").length;
    setup({ db, api });
    await vi.waitFor(() => expect(api.sent("getUpdates").length).toBeGreaterThan(before));
    expect(api.sent("getUpdates").at(-1)?.params.offset).toBe(update.update_id + 1);
  });

  it("stops when Telegram revokes the token or another program polls it", async () => {
    for (const [status, state] of [
      [401, "token_revoked"],
      [409, "token_in_use"],
    ] as const) {
      const t = setup();
      t.api.fail("getUpdates", { status });
      await t.connect();
      await vi.waitFor(() => expect(botRow(t.db)?.state).toBe(state));
      expect(t.api.sent("getUpdates").length).toBe(1);
      expect(t.warnings).toEqual([`The Telegram bot of coworker bot_a stopped: ${state}`]);
      expect(t.telegram.notice("bot_a")).toBe(
        telegramAgentText.stoppedNotice("notifier_bot", state),
      );
      await expect(t.call("coworker_telegram_send", { text: "hi" })).rejects.toThrow(
        telegramAgentText.noOwner,
      );
    }
  });

  it("tells the coworker's next task nothing while the bot works", async () => {
    const t = setup();
    expect(t.telegram.notice("bot_a")).toBeNull();
    await t.connect();
    expect(t.telegram.notice("bot_a")).toBeNull();
    await t.pair();
    expect(t.telegram.notice("bot_a")).toBeNull();
  });

  it("waits as long as Telegram asks", async () => {
    const t = setup();
    t.api.fail("getUpdates", { status: 429, retryAfter: 7 });
    t.api.fail("getUpdates", { status: 502 });
    await t.connect();
    await vi.waitFor(() => expect(t.api.waiting).toBe(1));
    expect(t.sleeps).toEqual([7000, 2000]);
  });

  it("stops every bot when the plugin stops", async () => {
    const t = setup();
    await t.connect();
    await vi.waitFor(() => expect(t.api.waiting).toBe(1));
    t.serving.abort();
    await t.served;
    expect(t.api.waiting).toBe(0);
  });

  it("forgets everything of a deleted coworker", async () => {
    const t = setup();
    const bots = new BotStore(
      t.db,
      () => t.state.now,
      INSTALLATION_OWNER,
      () => {},
    );
    const { id } = bots.create({ name: "Notifier" });
    t.owners.set("thr_x", id);
    await t.pair("thr_x");
    await t.deliver(t.message(OWNER, "task"));
    await vi.waitFor(() => expect(t.api.waiting).toBe(1));
    bots.remove(id);
    await t.telegram.forgetBot(id);
    expect(t.api.waiting).toBe(0);
    for (const table of [
      "telegram_bots",
      "telegram_conversations",
      "telegram_inputs",
      "telegram_seen",
    ])
      expect(t.db.prepare(`SELECT count(*) AS n FROM ${table}`).get(), table).toEqual({ n: 0 });
  });

  it("saves no token when the coworker is deleted while Telegram checks it", async () => {
    const t = setup();
    const { file } = await t.call("coworker_telegram_connect");
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    t.api.results.set("getMe", () => {
      t.owners.delete("thr_a");
      return BOT_USER;
    });
    await expect(t.call("coworker_telegram_finish")).rejects.toThrow(telegramAgentText.reassigned);
    expect(botRow(t.db)).toBeUndefined();
    expect(t.api.sent("getUpdates")).toEqual([]);
  });

  it("writes nothing for a bot deleted while it handled a message", async () => {
    const t = setup();
    await t.pair();
    t.api.results.set("sendChatAction", () => {
      t.db.prepare("DELETE FROM telegram_bots WHERE bot_id = 'bot_a'").run();
      t.db.prepare("DELETE FROM telegram_seen WHERE bot_id = 'bot_a'").run();
      return true;
    });
    await t.api.push(TOKEN, t.message(OWNER, "task"));
    await vi.waitFor(() => expect(t.api.sent("sendChatAction").length).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(t.db.prepare("SELECT count(*) AS n FROM telegram_seen").get()).toEqual({ n: 0 });
  });

  it("removes the coworker's unfinished forms when it is deleted", async () => {
    const t = setup();
    const { file } = await t.call("coworker_telegram_connect");
    t.files.set(file!, `TELEGRAM_BOT_TOKEN='${TOKEN}'\n`);
    await t.telegram.forgetBot("bot_a");
    expect(formFiles(t.files)).toEqual([]);
    expect(t.handoffs.take("thr_a", "telegram")).toBeNull();
  });

  it("keeps the same message to two bots apart", () => {
    const t = setup();
    const store = new TelegramStore(t.db);
    const hash = inputHash("the same words");
    store.noteInput(hash, "bot_a", "bot_a:1001:dm", t.state.now);
    store.noteInput(hash, "bot_b", "bot_b:1001:dm", t.state.now);
    expect(
      t.db.prepare("SELECT bot_id, conversation_key FROM telegram_inputs ORDER BY bot_id").all(),
    ).toEqual([
      { bot_id: "bot_a", conversation_key: "bot_a:1001:dm" },
      { bot_id: "bot_b", conversation_key: "bot_b:1001:dm" },
    ]);
  });

  it.each([
    "DELETE FROM telegram_conversations WHERE bot_id = 'bot_a'",
    "DELETE FROM telegram_conversations WHERE thread_id = 'thr_a'",
    "DELETE FROM telegram_inputs WHERE bot_id = 'bot_a'",
    "DELETE FROM telegram_inputs WHERE created_at < 5",
    "DELETE FROM telegram_seen WHERE bot_id = 'bot_a'",
    "DELETE FROM key_handoffs WHERE bot_id = 'bot_a'",
  ])("never scans a whole table: %s", (sql) => {
    const t = setup();
    const plan = t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
    expect(plan.map(({ detail }) => detail).join("; ")).toMatch(/USING (COVERING )?INDEX/u);
  });
});

describe("answers going back to Telegram", () => {
  const paired = async () => {
    const t = setup();
    await t.pair();
    const asked = t.message(OWNER, "status?");
    await t.deliver(asked);
    const sent = t.started[0]!.message;
    t.turns.set("thr_t1", t.telegramTurn("thr_t1", sent));
    t.api.calls.splice(0);
    return t;
  };

  it("sends the answer to a turn of Telegram messages", async () => {
    const t = await paired();
    await t.telegram.onIdle("thr_t1", "All **green**");
    expect(t.api.sent().map((each) => each.params)).toEqual([
      {
        chat_id: OWNER.id,
        text: "All <b>green</b>",
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      },
    ]);
  });

  it("keeps an answer in 1ma when anything else was in the turn", async () => {
    const t = await paired();
    const sent = t.started[0]!.message;
    t.turns.set("thr_t1", [
      ...t.telegramTurn("thr_t1", sent),
      { originPluginId: null, groups: [[{ type: "text", text: "typed in 1ma" }]] },
    ]);
    await t.telegram.onIdle("thr_t1", "answer");
    t.turns.set("thr_t1", null);
    await t.telegram.onIdle("thr_t1", "answer");
    t.turns.set("thr_t1", t.telegramTurn("thr_t1", "a text 1ma never forwarded"));
    await t.telegram.onIdle("thr_t1", "answer");
    t.turns.set("thr_t1", t.telegramTurn("thr_t1", sent));
    t.owners.set("thr_t1", "bot_b");
    await t.telegram.onIdle("thr_t1", "answer");
    expect(t.api.sent()).toEqual([]);
  });

  it("sends a long answer as a file and plain text when Telegram refuses the HTML", async () => {
    const t = await paired();
    await t.telegram.onIdle("thr_t1", `# Report\n\n${"line of the report\n".repeat(1000)}`);
    expect(t.api.sent("sendDocument")[0]?.params).toMatchObject({ chat_id: String(OWNER.id) });
    expect(String(t.api.sent("sendDocument")[0]?.params.document)).toContain("# Report");
    t.api.fail("sendMessage", { status: 400, description: "can't parse entities" });
    await t.telegram.onIdle("thr_t1", "All **green**");
    expect(t.api.sent().map((each) => each.params.text)).toEqual(["All <b>green</b>", "All green"]);
  });

  it("never answers into another conversation's chat", async () => {
    const t = await paired();
    const elsewhere = "a text that went to another chat";
    t.db
      .prepare(
        "INSERT INTO telegram_inputs (hash, bot_id, conversation_key, created_at) VALUES (?, 'bot_a', 'bot_a:999:dm', ?)",
      )
      .run(inputHash(elsewhere), t.state.now);
    t.db
      .prepare(
        "INSERT INTO telegram_conversations VALUES ('bot_a:999:dm', 'bot_a', 999, 'thr_t9', ?)",
      )
      .run(t.state.now);
    t.turns.set("thr_t1", t.telegramTurn("thr_t1", elsewhere));
    await t.telegram.onIdle("thr_t1", "answer");
    expect(t.api.sent()).toEqual([]);
  });

  it("tells the owner in their language when the task failed", async () => {
    const t = await paired();
    await t.telegram.onFailed("thr_t1");
    expect(t.api.sent()[0]?.params.text).toBe(telegramText.ru.taskFailed);
  });

  it("hashes exactly what went to the task", async () => {
    const t = await paired();
    const row = t.db
      .prepare("SELECT conversation_key AS key FROM telegram_inputs WHERE hash = ?")
      .get(inputHash(t.started[0]!.message));
    expect(row).toEqual({ key: `bot_a:${OWNER.id}:dm` });
  });
});

describe("coworker_telegram_send", () => {
  it("writes to the owner at most twenty times an hour", async () => {
    const t = setup();
    await t.pair();
    for (let index = 0; index < SENDS_PER_HOUR; index += 1)
      await t.call("coworker_telegram_send", { text: `report ${index}` });
    await expect(t.call("coworker_telegram_send", { text: "one more" })).rejects.toThrow(
      telegramAgentText.overLimit,
    );
    t.state.now += 60 * 60 * 1000;
    await expect(t.call("coworker_telegram_send", { text: "next hour" })).resolves.toEqual({
      sent: true,
    });
    expect(t.api.sent().filter((each) => each.params.chat_id === OWNER.id).length).toBe(
      SENDS_PER_HOUR + 2,
    );
  });

  it("needs a paired bot", async () => {
    const t = setup();
    await expect(t.call("coworker_telegram_send", { text: "hi" })).rejects.toThrow(
      telegramAgentText.notConnected,
    );
    await t.connect();
    await expect(t.call("coworker_telegram_send", { text: "hi" })).rejects.toThrow(
      telegramAgentText.noOwner,
    );
  });
});
