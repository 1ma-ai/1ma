import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { telegramAgentText as text, telegramLanguage, telegramText } from "../../strings.js";
import { BotsError } from "../errors.js";
import { parseHandoff, type HandoffStore, type HostFile } from "../integration-keys.js";
import {
  displayName,
  LONG_POLL_SECONDS,
  TelegramApiError,
  telegramApi,
  type Fetch,
  type TelegramApi,
  type TelegramCallbackQuery,
  type TelegramMessage,
  type TelegramUpdate,
  type TelegramUser,
} from "./api.js";
import { TelegramClaimCodes } from "./orca/main/telegram/telegram-claim-codes.js";
import {
  buildReplyDocumentSummary,
  chunkTelegramHtml,
  escapeTelegramHtml,
  markdownToTelegramHtml,
  shouldAttachReplyDocument,
  stripTelegramHtml,
} from "./orca/main/telegram/telegram-format.js";
import { dmKey, POLLED_STATES, TelegramStore, type SentPrompt, type TelegramBot } from "./store.js";
import { promptOf, type PromptResolution } from "./prompts.js";
import { inputHash, telegramConversationOf, type TurnPick, type TurnRequest } from "./turns.js";

export const TELEGRAM_TOOLS = [
  "bot_telegram_connect",
  "bot_telegram_finish",
  "bot_telegram_status",
  "bot_telegram_disconnect",
  "bot_telegram_send",
] as const;

export const TOKEN_NAME = "TELEGRAM_BOT_TOKEN";
export const TELEGRAM_HANDOFF_FOLDER = "telegram";
const TOKEN = /^\d{5,15}:[A-Za-z0-9_-]{30,64}$/u;
// Orca's values: a direct message older than a day is not answered after a
// restart.
export const STALE_DM_MS = 24 * 60 * 60 * 1000;
export const TEXT_MAX = 8_000;
const TITLE_MAX = 60;
export const SENDS_PER_HOUR = 20;
const NOTICE_EVERY_MS = 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
// What retrying cannot change: the bot's own setup (no project, gone) or
// Telegram refusing the message itself. Anything else is retried.
const lasting = (error: unknown) =>
  (error instanceof BotsError && error.code !== "conflict") ||
  (error instanceof TelegramApiError &&
    error.status !== null &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 429);

export interface TelegramHost {
  db: Database.Database;
  pluginId: string;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  fetch: Fetch;
  apiBase: string;
  warn(message: string): void;
  // The bot a task belongs to now, or null.
  botOfThread(threadId: string): string | null;
  // Throws when the task is not a bot's.
  requireBot(threadId: string): string;
  botName(botId: string): string;
  botRole(botId: string): string;
  // A turn the owner opened by writing in 1ma, in a task no routine started.
  mayConfirm(threadId: string): Promise<boolean>;
  storage(threadId: string): Promise<{ hostId: string; root: string }>;
  joinPath(root: string, relative: string): string;
  readFile(file: HostFile): Promise<string | null>;
  removeFile(file: HostFile): Promise<void>;
  handoffs: HandoffStore;
  // The task exists and is not archived.
  threadOpen(threadId: string): Promise<boolean>;
  sendToThread(threadId: string, message: string): Promise<void>;
  // What the bot's New tasks settings still lack for a task nobody
  // watches start (project, model, permission mode).
  missingStart(botId: string): string[];
  // Starts a task of the bot with its New tasks settings alone; returns its id.
  startThread(botId: string, message: string, title: string): Promise<string>;
  turnRequests(threadId: string, pick: TurnPick): Promise<TurnRequest[] | null>;
  threadTitle(threadId: string): Promise<string>;
  resolveInteraction(
    threadId: string,
    interactionId: string,
    resolution: PromptResolution,
  ): Promise<void>;
  // The request's status, or null when it is gone.
  interactionStatus(threadId: string, interactionId: string): Promise<string | null>;
}

// What the plugin reads of a request a task waits on.
export interface WaitingRequest {
  id: string;
  status: string;
  turnId: string | null;
  payload: unknown;
}

export interface TelegramTool<Schema extends z.ZodType = z.ZodType> {
  name: (typeof TELEGRAM_TOOLS)[number];
  description: string;
  parameters: Schema;
  execute(params: z.output<Schema>, ctx: { threadId: string }): Promise<string>;
}

const tool = <Schema extends z.ZodType>(definition: TelegramTool<Schema>) =>
  definition as unknown as TelegramTool;

const answeredElsewhere = (status: string | null) =>
  status === "resolved" || status === "resolving";

const PRESS = /^p:([0-9a-f]{16}):(\d{1,2})$/u;

const ownerOf = (user: TelegramUser) => ({
  tgId: user.id,
  name: displayName(user),
  language: user.language_code ?? "",
});

const commandOf = (message: string, username: string) => {
  const match = /^\/([a-z]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/u.exec(message.trim());
  if (match === null) return null;
  const [, name, addressed, rest] = match;
  if (addressed !== undefined && addressed.toLowerCase() !== username.toLowerCase()) return null;
  return { name: name!, rest: rest?.trim() ?? "" };
};

export function createTelegram(host: TelegramHost) {
  const store = new TelegramStore(host.db);
  const codes = new TelegramClaimCodes(host.now);
  const loops = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const noticed = new Map<string, number>();
  const sends = new Map<string, number[]>();
  let serving: AbortSignal | null = null;

  const apiOf = (bot: TelegramBot): TelegramApi => telegramApi(bot.token, host.fetch, host.apiBase);

  const say = async (api: TelegramApi, chatId: number, message: string) => {
    await api.call("sendMessage", { chat_id: chatId, text: message });
  };

  // Markdown as Telegram HTML in parts Telegram takes, or one file when that
  // would be many parts; plain text when Telegram refuses the HTML.
  const deliver = async (api: TelegramApi, chatId: number, markdown: string) => {
    const chunks = chunkTelegramHtml(markdownToTelegramHtml(markdown));
    if (chunks.length === 0) return;
    if (shouldAttachReplyDocument(markdown, chunks)) {
      await api.upload(
        "sendDocument",
        {
          chat_id: String(chatId),
          caption: escapeTelegramHtml(buildReplyDocumentSummary(markdown)),
          parse_mode: "HTML",
        },
        { field: "document", name: "reply.md", content: markdown },
      );
      return;
    }
    for (const chunk of chunks) {
      try {
        await api.call("sendMessage", {
          chat_id: chatId,
          text: chunk,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        });
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.status !== 400) throw error;
        await api.call("sendMessage", { chat_id: chatId, text: stripTelegramHtml(chunk) });
      }
    }
  };

  const bestEffort = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch {
      // Telegram may refuse a nicety (a typing sign, a reaction); the message itself went.
    }
  };

  // A message for the task: into the conversation's task while it is still
  // this bot's and open, otherwise into a new one.
  const forward = async (bot: TelegramBot, message: TelegramMessage, body: string) => {
    const key = dmKey(bot.botId, message.chat.id);
    const cut = body.length > TEXT_MAX;
    const kept = cut ? body.slice(0, TEXT_MAX).replace(/[\uD800-\uDBFF]$/u, "") : body;
    const full = [
      text.fromOwner(bot.owner!.name, message.message_id),
      kept,
      ...(cut ? [text.cut(TEXT_MAX)] : []),
    ].join("\n");
    const hash = inputHash(full);
    // The same message again (under a new update id, or after a restart that
    // came before the update was marked handled) is not handed over twice.
    if (store.wasDelivered(hash, bot.botId)) return;
    store.noteInput(hash, bot.botId, key, host.now());
    const linked = store.conversation(key);
    const stillLinked = () =>
      linked !== null &&
      host.botOfThread(linked.threadId) === bot.botId &&
      store.conversation(key)?.threadId === linked.threadId;
    if (
      linked !== null &&
      stillLinked() &&
      (await host.threadOpen(linked.threadId)) &&
      stillLinked()
    ) {
      await host.sendToThread(linked.threadId, full);
      store.touch(key, linked.threadId, host.now());
    } else {
      if (linked !== null) store.unlink(key);
      const title = text.title(kept.replace(/\s+/gu, " ").trim().slice(0, TITLE_MAX));
      const threadId = await host.startThread(bot.botId, full, title);
      store.link({ key, botId: bot.botId, chatId: message.chat.id, threadId }, host.now());
    }
    store.delivered(hash, bot.botId);
    await bestEffort(
      apiOf(bot).call("sendChatAction", { chat_id: message.chat.id, action: "typing" }),
    );
  };

  const onMessage = async (bot: TelegramBot, message: TelegramMessage) => {
    const from = message.from;
    if (from === undefined || from.is_bot) return;
    const api = apiOf(bot);
    if (message.chat.type !== "private") {
      await bestEffort(api.call("leaveChat", { chat_id: message.chat.id }));
      return;
    }
    if (host.now() - message.date * 1000 > STALE_DM_MS) return;
    const body = message.text ?? message.caption;
    if (body === undefined) return;
    const language = telegramText[telegramLanguage(from.language_code)];
    if (bot.owner === null) {
      const check = codes.check(bot.botId, body);
      if (check === "match") {
        if (store.claim(bot.botId, ownerOf(from)))
          await say(api, message.chat.id, language.paired(host.botName(bot.botId)));
      } else if (check === "wrong") {
        await say(api, message.chat.id, language.wrongCode);
      } else if (check === "not_a_guess") {
        const key = `${bot.botId}:${message.chat.id}`;
        const last = noticed.get(key);
        if (last === undefined || host.now() - last >= NOTICE_EVERY_MS) {
          noticed.set(key, host.now());
          await say(api, message.chat.id, language.notSetUp);
        }
      }
      return;
    }
    // People other than the owner come with members (a later step).
    if (from.id !== bot.owner.tgId) return;
    const owner = ownerOf(from);
    if (owner.name !== bot.owner.name || owner.language !== bot.owner.language) {
      store.noteOwner(bot.botId, owner.name, owner.language);
      bot = { ...bot, owner };
    }
    const command = commandOf(body, bot.username);
    if (command?.name === "start" || command?.name === "help") {
      await say(
        api,
        message.chat.id,
        language.help(host.botName(bot.botId), host.botRole(bot.botId)),
      );
      return;
    }
    if (command?.name === "new") {
      store.unlink(dmKey(bot.botId, message.chat.id));
      if (command.rest === "") {
        await bestEffort(
          api.call("setMessageReaction", {
            chat_id: message.chat.id,
            message_id: message.message_id,
            reaction: [{ type: "emoji", emoji: "👌" }],
          }),
        );
        return;
      }
      await forward(bot, message, command.rest);
      return;
    }
    await forward(bot, message, body);
  };

  const languageOf = (bot: TelegramBot) => telegramText[telegramLanguage(bot.owner?.language)];

  // The request's message keeps its text and loses its buttons.
  const closeMessage = (bot: TelegramBot, prompt: SentPrompt, line: string) =>
    prompt.messageId === null
      ? Promise.resolve()
      : bestEffort(
          apiOf(bot).call("editMessageText", {
            chat_id: prompt.chatId,
            message_id: prompt.messageId,
            text: `${prompt.html}\n\n${escapeTelegramHtml(line)}`,
            parse_mode: "HTML",
          }),
        );

  // A button answers the request in the task, once, and only for the owner.
  const onPress = async (bot: TelegramBot, query: TelegramCallbackQuery) => {
    const language = languageOf(bot);
    const answer = (line?: string) =>
      bestEffort(
        apiOf(bot).call("answerCallbackQuery", {
          callback_query_id: query.id,
          ...(line !== undefined && { text: line }),
        }),
      );
    const press = PRESS.exec(query.data ?? "");
    if (bot.owner === null || query.from.id !== bot.owner.tgId || press === null) return answer();
    const prompt = store.prompt(press[1]!);
    const choice = prompt?.choices[Number(press[2])];
    if (
      prompt === null ||
      choice === undefined ||
      prompt.botId !== bot.botId ||
      query.message?.message_id !== prompt.messageId ||
      query.message.chat.id !== prompt.chatId ||
      host.botOfThread(prompt.threadId) !== bot.botId ||
      !store.closePrompt(prompt.id)
    )
      return answer(language.closed);
    try {
      await host.resolveInteraction(prompt.threadId, prompt.interactionId, choice.resolution);
    } catch (error) {
      const status = await host
        .interactionStatus(prompt.threadId, prompt.interactionId)
        .catch(() => "pending");
      if (status === "pending") {
        // Not taken, and the task still waits: the buttons stay for another try.
        store.reopenPrompt(prompt.id);
        host.warn(
          `A Telegram answer to task ${prompt.threadId} was not taken: ${error instanceof Error ? error.message : String(error)}`,
        );
        return answer();
      }
      await closeMessage(
        bot,
        prompt,
        answeredElsewhere(status) ? language.answeredIn1ma : language.closed,
      );
      return answer(language.closed);
    }
    const name = displayName(query.from);
    await closeMessage(
      bot,
      prompt,
      choice.outcome === "allowed"
        ? language.allowedBy(name)
        : choice.outcome === "denied"
          ? language.deniedBy(name)
          : language.chosenBy(choice.label, name),
    );
    await answer();
  };

  const onUpdate = async (bot: TelegramBot, update: TelegramUpdate) => {
    if (update.message !== undefined) await onMessage(bot, update.message);
    if (update.callback_query !== undefined) await onPress(bot, update.callback_query);
    const member = update.my_chat_member;
    if (
      member !== undefined &&
      member.chat.type !== "private" &&
      ["member", "administrator", "restricted"].includes(member.new_chat_member.status)
    )
      await bestEffort(apiOf(bot).call("leaveChat", { chat_id: member.chat.id }));
  };

  const stopped = (botId: string, token: string, state: "token_revoked" | "token_in_use") => {
    if (store.setState(botId, token, state))
      host.warn(`The Telegram bot of bot ${botId} stopped: ${state}`);
  };

  // Long polling for one bot until it is disconnected, its token stops
  // working or the plugin stops. Telegram forgets an update only once the
  // next poll starts after it, so polling goes on after an update only once
  // it was handled.
  const poll = async (botId: string, signal: AbortSignal) => {
    let backoff = BACKOFF_MIN_MS;
    const failing = new Set<number>();
    const wait = async (error: unknown) => {
      const after = error instanceof TelegramApiError ? error.retryAfterSeconds : null;
      await host.sleep(after !== null ? after * 1000 : backoff, signal);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    };
    while (!signal.aborted) {
      const bot = store.bot(botId);
      if (bot === null || !POLLED_STATES.includes(bot.state)) return;
      let updates: TelegramUpdate[];
      try {
        updates = await apiOf(bot).call<TelegramUpdate[]>(
          "getUpdates",
          {
            offset: bot.offset,
            timeout: LONG_POLL_SECONDS,
            allowed_updates: ["message", "my_chat_member", "callback_query"],
          },
          signal,
        );
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramApiError && error.status === 401) {
          stopped(botId, bot.token, "token_revoked");
          return;
        }
        if (error instanceof TelegramApiError && error.status === 409) {
          stopped(botId, bot.token, "token_in_use");
          return;
        }
        await wait(error);
        continue;
      }
      let failed = false;
      for (const update of updates) {
        const current = store.bot(botId);
        if (signal.aborted || current === null || current.token !== bot.token) return;
        if (store.seen(botId, update.update_id)) {
          store.handled(botId, update.update_id);
          continue;
        }
        try {
          await onUpdate(current, update);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          if (!lasting(error)) {
            // A passing outage: the same update is tried again, and polling
            // goes no further until it is handled.
            if (!failing.has(update.update_id))
              host.warn(
                `Telegram update ${update.update_id} of bot ${botId} failed and is retried: ${reason}`,
              );
            failing.add(update.update_id);
            failed = true;
            await wait(error);
            break;
          }
          host.warn(`Telegram update ${update.update_id} of bot ${botId} is skipped: ${reason}`);
          const message = update.message;
          if (
            error instanceof BotsError &&
            message?.chat.type === "private" &&
            current.owner !== null &&
            message.from?.id === current.owner.tgId
          ) {
            const language = telegramText[telegramLanguage(current.owner.language)];
            await bestEffort(say(apiOf(current), message.chat.id, language.startFailed));
          }
        }
        failing.delete(update.update_id);
        if (store.bot(botId)?.token !== bot.token) return;
        store.handled(botId, update.update_id);
      }
      if (!failed) backoff = BACKOFF_MIN_MS;
    }
  };

  const startLoop = (botId: string) => {
    if (serving === null || serving.aborted || loops.has(botId)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([serving, controller.signal]);
    const done = poll(botId, signal)
      .catch((error: unknown) =>
        host.warn(
          `Telegram polling of bot ${botId} stopped: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        if (loops.get(botId)?.controller === controller) loops.delete(botId);
      });
    loops.set(botId, { controller, done });
  };

  const stopLoop = async (botId: string) => {
    const loop = loops.get(botId);
    if (loop === undefined) return;
    loop.controller.abort();
    loops.delete(botId);
    await loop.done;
  };

  const serve = async (signal: AbortSignal) => {
    serving = signal;
    for (const bot of store.polled()) startLoop(bot.botId);
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.all([...loops.values()].map((loop) => loop.done));
    loops.clear();
  };

  // The conversation an ended turn answers: only a turn made of nothing but
  // this conversation's Telegram messages, in a task still the bot's.
  const answering = async (threadId: string, pick: TurnPick) => {
    const botId = host.botOfThread(threadId);
    if (botId === null) return null;
    const bot = store.bot(botId);
    if (bot?.owner == null || bot.state !== "connected") return null;
    if (store.conversationOfThread(threadId, botId) === null) return null;
    const requests = await host.turnRequests(threadId, pick);
    const key = telegramConversationOf(requests, host.pluginId, (hash) =>
      store.conversationOfInput(hash, botId),
    );
    if (key === null) return null;
    const conversation = store.conversation(key);
    if (conversation?.threadId !== threadId || host.botOfThread(threadId) !== botId) return null;
    const current = store.bot(botId);
    if (current === null || current.token !== bot.token) return null;
    return { bot: current, conversation };
  };

  const reported = (threadId: string, work: () => Promise<void>) =>
    work().catch((error: unknown) =>
      host.warn(
        `Could not answer in Telegram for task ${threadId}: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );

  // Requests answered in 1ma, or no longer waited on, lose their buttons.
  const settle = (threadId: string) =>
    reported(threadId, async () => {
      for (const prompt of store.openPrompts(threadId)) {
        const status = await host.interactionStatus(threadId, prompt.interactionId);
        if (status === "pending" || status === "resolving") continue;
        const bot = store.bot(prompt.botId);
        if (bot === null || !store.closePrompt(prompt.id)) continue;
        const language = languageOf(bot);
        await closeMessage(
          bot,
          prompt,
          answeredElsewhere(status) ? language.answeredIn1ma : language.closed,
        );
      }
    });

  // A request the task now waits on, in a turn that came from Telegram:
  // buttons when they can answer it, otherwise a pointer to the task in 1ma.
  const onPending = (threadId: string, request: WaitingRequest) =>
    reported(threadId, async () => {
      // A request of no turn (a plugin's card) cannot be tied to Telegram.
      if (request.status !== "pending" || request.turnId === null) return;
      const found = await answering(threadId, { turnId: request.turnId });
      if (found?.bot.owner == null) return;
      const { bot, conversation } = found;
      const owner = found.bot.owner;
      const language = telegramLanguage(owner.language);
      const botName = host.botName(bot.botId);
      const prompt = promptOf(request.payload, botName, language);
      if (prompt === null) return;
      const id = randomBytes(8).toString("hex");
      const buttons =
        prompt.kind === "buttons"
          ? prompt.choices.map((choice, index) => ({
              text: choice.label,
              callback_data: `p:${id}:${index}`,
            }))
          : [];
      const html =
        prompt.kind === "buttons"
          ? prompt.html
          : escapeTelegramHtml(
              telegramText[language].answerIn1ma(botName, await host.threadTitle(threadId)),
            );
      const chatId = prompt.forOwner ? owner.tgId : conversation.chatId;
      // The title was awaited: the task may have left the bot meanwhile.
      if (
        host.botOfThread(threadId) !== bot.botId ||
        store.conversation(conversation.key)?.threadId !== threadId ||
        store.bot(bot.botId)?.token !== bot.token
      )
        return;
      const added = store.addPrompt(
        {
          id,
          botId: bot.botId,
          threadId,
          interactionId: request.id,
          chatId,
          html,
          choices: prompt.kind === "buttons" ? prompt.choices : [],
        },
        host.now(),
      );
      if (!added) return;
      try {
        const sent = await apiOf(bot).call<TelegramMessage>("sendMessage", {
          chat_id: chatId,
          text: html,
          parse_mode: "HTML",
          ...(buttons.length > 0 && {
            reply_markup: {
              inline_keyboard: prompt.forOwner ? [buttons] : buttons.map((button) => [button]),
            },
          }),
        });
        store.setPromptMessage(id, sent.message_id);
      } catch (error) {
        store.removePrompt(id);
        throw error;
      }
    });

  const onIdle = (threadId: string, lastText: string | null) =>
    reported(threadId, async () => {
      await settle(threadId);
      if (lastText === null || lastText.trim() === "") return;
      const found = await answering(threadId, { ended: true });
      if (found === null) return;
      await deliver(apiOf(found.bot), found.conversation.chatId, lastText);
    });

  const onFailed = (threadId: string) =>
    reported(threadId, async () => {
      await settle(threadId);
      const found = await answering(threadId, { ended: false });
      if (found === null) return;
      const language = telegramText[telegramLanguage(found.bot.owner?.language)];
      await say(apiOf(found.bot), found.conversation.chatId, language.taskFailed);
    });

  const ownerTurn = async (threadId: string, action: string) => {
    if (!(await host.mayConfirm(threadId)))
      throw new BotsError("forbidden", text.ownerOnly(action));
  };

  const connectedBot = (botId: string) => {
    const bot = store.bot(botId);
    if (bot === null) throw new BotsError("not_found", text.notConnected);
    return bot;
  };

  const requireStart = (botId: string) => {
    const missing = host.missingStart(botId);
    if (missing.length > 0) throw new BotsError("invalid", text.notConfigured(missing));
  };

  const finish = async (threadId: string) => {
    const handoff = host.handoffs.take(threadId, "telegram");
    if (handoff === null) {
      host.requireBot(threadId);
      await ownerTurn(threadId, text.actions.finish);
      throw new BotsError("conflict", text.noHandoff);
    }
    let unwritten = false;
    let removed = false;
    try {
      const botId = host.requireBot(threadId);
      await ownerTurn(threadId, text.actions.finish);
      requireStart(botId);
      const content = await host.readFile(handoff.file).catch((error: unknown) => {
        if (error instanceof BotsError) throw error;
        throw new BotsError("conflict", text.unreadable);
      });
      if (content === null) {
        unwritten = true;
        host.handoffs.putBack(threadId, handoff);
        throw new BotsError("conflict", text.notWritten);
      }
      // The token is in memory now: the file goes before any wait on Telegram.
      removed = true;
      await host.removeFile(handoff.file);
      if (handoff.botId !== botId) throw new BotsError("conflict", text.reassigned);
      const parsed = parseHandoff(content, [TOKEN_NAME]);
      if (!parsed.ok) throw new BotsError("invalid", text.notFresh);
      const token = parsed.values.get(TOKEN_NAME)!.trim();
      if (!TOKEN.test(token)) throw new BotsError("invalid", text.badToken);
      const api = telegramApi(token, host.fetch, host.apiBase);
      let me: TelegramUser;
      try {
        me = await api.call<TelegramUser>("getMe");
      } catch (error) {
        const refused =
          error instanceof TelegramApiError && (error.status === 401 || error.status === 404);
        throw new BotsError("conflict", refused ? text.rejected : text.unreachable);
      }
      const holder = store.botByTelegramId(me.id);
      if (holder !== null && holder.botId !== botId)
        throw new BotsError("conflict", text.takenBy(host.botName(holder.botId)));
      // Polling needs no webhook, and what waited in Telegram before now is not answered.
      try {
        await api.call("deleteWebhook", { drop_pending_updates: true });
      } catch {
        throw new BotsError("conflict", text.unreachable);
      }
      await stopLoop(botId);
      // The bot may have been deleted or the task moved while Telegram answered.
      if (host.botOfThread(threadId) !== botId) throw new BotsError("conflict", text.reassigned);
      const username = me.username ?? String(me.id);
      store.connect({ botId, tgBotId: me.id, username, token, offset: 0, at: host.now() });
      codes.clear(botId);
      const code = codes.current(botId);
      await bestEffort(api.call("setMyCommands", { commands: telegramText.en.commands }));
      await bestEffort(
        api.call("setMyCommands", { commands: telegramText.ru.commands, language_code: "ru" }),
      );
      startLoop(botId);
      return JSON.stringify({ username, pairCode: code, next: text.connected(username, code) });
    } finally {
      if (!unwritten && !removed) await host.removeFile(handoff.file);
    }
  };

  const tools: TelegramTool[] = [
    tool({
      name: "bot_telegram_connect",
      description: text.tools.connect,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        await ownerTurn(ctx.threadId, text.actions.connect);
        requireStart(botId);
        const { hostId, root } = await host.storage(ctx.threadId);
        const file = {
          hostId,
          path: host.joinPath(
            root,
            `${TELEGRAM_HANDOFF_FOLDER}/${randomBytes(12).toString("hex")}.env`,
          ),
        };
        const previous = host.handoffs.replace(ctx.threadId, {
          purpose: "telegram",
          botId,
          projectId: "",
          names: [TOKEN_NAME],
          file,
        });
        if (previous !== null) await host.removeFile(previous.file);
        return JSON.stringify({ file: file.path, next: text.prepared(file.path) });
      },
    }),
    tool({
      name: "bot_telegram_finish",
      description: text.tools.finish,
      parameters: z.object({}),
      execute: (_input, ctx) => finish(ctx.threadId),
    }),
    tool({
      name: "bot_telegram_status",
      description: text.tools.status,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        const bot = store.bot(botId);
        if (bot === null) return JSON.stringify({ connected: false, next: text.notConnected });
        const pairCode =
          bot.state === "waiting_for_pair" && (await host.mayConfirm(ctx.threadId))
            ? codes.current(botId)
            : undefined;
        return JSON.stringify({
          connected: true,
          username: bot.username,
          state: bot.state,
          owner: bot.owner?.name ?? null,
          connectedAt: new Date(bot.connectedAt).toISOString(),
          ...(pairCode !== undefined && { pairCode }),
        });
      },
    }),
    tool({
      name: "bot_telegram_disconnect",
      description: text.tools.disconnect,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        await ownerTurn(ctx.threadId, text.actions.disconnect);
        const bot = connectedBot(botId);
        await stopLoop(botId);
        store.forget(botId);
        codes.clear(botId);
        return JSON.stringify({
          disconnected: bot.username,
          next: text.disconnected(bot.username),
        });
      },
    }),
    tool({
      name: "bot_telegram_send",
      description: text.tools.send,
      parameters: z.object({ text: z.string().trim().min(1).max(TEXT_MAX) }),
      execute: async ({ text: message }, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        const bot = connectedBot(botId);
        if (bot.owner === null) throw new BotsError("conflict", text.noOwner);
        if (bot.state !== "connected") throw new BotsError("conflict", text.stopped(bot.state));
        const recent = (sends.get(botId) ?? []).filter((at) => host.now() - at < HOUR_MS);
        if (recent.length >= SENDS_PER_HOUR) throw new BotsError("conflict", text.overLimit);
        sends.set(botId, [...recent, host.now()]);
        try {
          await deliver(apiOf(bot), bot.owner.tgId, message);
        } catch (error) {
          if (error instanceof TelegramApiError)
            throw new BotsError("conflict", text.sendFailed(error.message));
          throw error;
        }
        return JSON.stringify({ sent: true });
      },
    }),
  ];

  return {
    tools,
    serve,
    onIdle,
    onFailed,
    onPending,
    onActive: settle,
    // The bot was deleted: its rows went with it.
    forgetBot: async (botId: string) => {
      await stopLoop(botId);
      codes.clear(botId);
      for (const handoff of host.handoffs.takeAllOf(botId))
        await host
          .removeFile(handoff.file)
          .catch((error: unknown) =>
            host.warn(
              `The secure form file of deleted bot ${botId} was not removed: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
    },
    // What the bot's next task is told: a bot that stopped by itself.
    notice: (botId: string) => {
      const bot = store.bot(botId);
      return bot === null || POLLED_STATES.includes(bot.state)
        ? null
        : text.stoppedNotice(bot.username, bot.state);
    },
    // A task deleted or moved to another bot: its requests are no longer
    // answered from Telegram.
    forgetThread: (threadId: string) =>
      reported(threadId, async () => {
        for (const prompt of store.unlinkThread(threadId)) {
          const bot = store.bot(prompt.botId);
          if (bot !== null) await closeMessage(bot, prompt, languageOf(bot).closed);
        }
      }),
  };
}
