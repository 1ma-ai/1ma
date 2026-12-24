import { createHash, randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import {
  chatAllowed,
  OUTWARD_PRESS,
  outwardActions,
  type OutwardHost,
} from "../outward/actions.js";
import {
  email,
  webhook,
  tools as proposalTools,
  type ProposalTool,
} from "../outward/connectors.js";
import { proposedTask, type CardAction, type ChatSchedules } from "../chat/schedules.js";
import { telegramSchedules, telegramSource, type Company } from "./schedules.js";
import { PHONE_NAME, phoneHash } from "./provision.js";
import {
  agentText,
  outwardAgentText,
  packageText,
  scheduleAlertText,
  telegramAgentText as text,
  telegramLanguage,
  telegramText,
} from "../../strings.js";
import type { ScheduleAlert } from "../routines/scheduler.js";
import { BotsError } from "../errors.js";
import { fenceQuotedText, inlineUntrusted } from "../routines/orca/quoted-text-fence.js";
import { parseHandoff, type HandoffStore, type HostFile } from "../integration-keys.js";
import {
  displayName,
  LONG_POLL_SECONDS,
  TelegramApiError,
  telegramApi,
  type Fetch,
  type TelegramApi,
  type TelegramCallbackQuery,
  type TelegramChatMember,
  type TelegramEntity,
  type TelegramMessage,
  type TelegramSharedUser,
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
import {
  accessHold,
  type AccessRequest,
  chainKey,
  dmKey,
  generalKey,
  POLLED_STATES,
  topicKey,
  type Conversation,
  TelegramStore,
  type Person,
  type SentPrompt,
  type TelegramBot,
} from "./store.js";
import { carriesFiles, fetchFiles, type FileNote, type InboundFile } from "./media.js";
import { promptOf, type PromptResolution } from "./prompts.js";
import type { TaskAttachment } from "../chat/attach.js";
import type { FileChannel, FileTarget, OutFile } from "../chat/send-file.js";
import { inputHash, chatConversationOf, type TurnPick, type TurnRequest } from "../chat/turns.js";
import { isRunning, stopTurn, type StopHost } from "../chat/stop.js";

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
// In a group half an hour later the talk has moved on.
export const STALE_GROUP_MS = 30 * 60 * 1000;
export const TEXT_MAX = 8_000;
const TITLE_MAX = 60;
export const SENDS_PER_HOUR = 20;
// Telegram's limit for a document's caption.
const CAPTION_LIMIT = 1024;
// A person other than the owner starts at most this many turns an hour.
export const PERSON_MESSAGES_PER_HOUR = 30;
// The owner gets at most this many access requests an hour.
export const ACCESS_REQUESTS_PER_HOUR = 10;
const PICK_REQUEST = 1;
// A Telegram name is at most 129 characters and a username 32, so this many
// lines stay well under a message's 4,096.
export const PEOPLE_PER_MESSAGE = 20;
const NOTICE_EVERY_MS = 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// getUpdates gives at most this many updates at once.
const UPDATES_PAGE = 100;
const BACKOFF_MIN_MS = 1_000;
// How long and how often polling waits for the rest of an album.
const ALBUM_WAIT_MS = 1_000;
const ALBUM_WAITS = 3;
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

export type { TaskAttachment };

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
  company?: Company;
  schedules: ChatSchedules;
  outward?: OutwardHost;
  allGroupMembers?(botId: string): boolean;
  storage(threadId: string): Promise<{ hostId: string; root: string }>;
  joinPath(root: string, relative: string): string;
  readFile(file: HostFile): Promise<string | null>;
  removeFile(file: HostFile): Promise<void>;
  handoffs: HandoffStore;
  // The task exists and is not archived.
  threadOpen(threadId: string): Promise<boolean>;
  // Files a message brought, uploaded into the task's project.
  attachTo(threadId: string, files: readonly InboundFile[]): Promise<TaskAttachment[]>;
  // The message and the files uploaded for it.
  sendToThread(
    threadId: string,
    message: string,
    attached: readonly TaskAttachment[],
  ): Promise<void>;
  // What the bot's New tasks settings still lack for a task nobody
  // watches start (project, model, permission mode).
  missingStart(botId: string): string[];
  // Starts a task of the bot with its New tasks settings alone; returns its id.
  startThread(
    botId: string,
    message: string,
    title: string,
    files: readonly InboundFile[],
  ): Promise<string>;
  // What 1ma's voice service hears in a voice message; null when it cannot.
  transcribe(file: InboundFile): Promise<string | null>;
  turnRequests(threadId: string, pick: TurnPick): Promise<TurnRequest[] | null>;
  threadTitle(threadId: string): Promise<string>;
  resolveInteraction(
    threadId: string,
    interactionId: string,
    resolution: PromptResolution,
  ): Promise<void>;
  // The request's status, or null when it is gone.
  interactionStatus(threadId: string, interactionId: string): Promise<string | null>;
  stops: StopHost;
}

// What the plugin reads of a request a task waits on.
export interface WaitingRequest {
  id: string;
  status: string;
  turnId: string | null;
  payload: unknown;
}

export interface TelegramTool<Schema extends z.ZodType = z.ZodType> {
  name: (typeof TELEGRAM_TOOLS)[number] | ProposalTool | "bot_propose_task";
  description: string;
  parameters: Schema;
  execute(params: z.output<Schema>, ctx: { threadId: string }): Promise<string>;
}

const tool = <Schema extends z.ZodType>(definition: TelegramTool<Schema>) =>
  definition as unknown as TelegramTool;

const answeredElsewhere = (status: string | null) =>
  status === "resolved" || status === "resolving";

const PRESS = /^p:([0-9a-f]{16}):(\d{1,2})$/u;
const REMOVE = /^r:(\d{1,16})$/u;
const ASK = /^q:([0-9a-f]{16})$/u;
const DECIDE = /^g([ad]):([0-9a-f]{16})$/u;

// A note's button belongs to the pairing it was sent under: after a new
// token or owner it asks no one.
const pairingOf = (bot: TelegramBot & { owner: { tgId: number } }) =>
  createHash("sha256")
    .update(`${bot.botId}:${bot.owner.tgId}:${bot.connectedAt}`)
    .digest("hex")
    .slice(0, 16);

const who = (name: string, username: string | null) =>
  username === null ? name : `${name} (@${username})`;

const personOf = (user: TelegramUser): Person => ({
  tgId: user.id,
  name: displayName(user),
  username: user.username ?? null,
  language: user.language_code ?? "",
});

const sharedName = (user: TelegramSharedUser) =>
  [user.first_name, user.last_name].filter(Boolean).join(" ").slice(0, 64) ||
  (user.username === undefined ? String(user.user_id) : `@${user.username}`);

const ownerOf = (user: TelegramUser) => ({
  tgId: user.id,
  name: displayName(user),
  language: user.language_code ?? "",
});

// Where in a group a message goes: as a reply, and in a forum topic.
interface Place {
  replyTo: number | null;
  topic: number | null;
}

const placed = (place: Place | null) => ({
  ...(place?.replyTo != null && {
    reply_parameters: { message_id: place.replyTo, allow_sending_without_reply: true },
  }),
  ...(place?.topic != null && { message_thread_id: place.topic }),
});

const topicOf = (key: string) => {
  const match = /:topic:(\d+)$/u.exec(key);
  return match === null ? null : Number(match[1]);
};

const commandOf = (message: string, username: string) => {
  const match = /^\/([a-z]+)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/u.exec(message.trim());
  if (match === null) return null;
  const [, name, addressed, rest] = match;
  if (addressed !== undefined && addressed.toLowerCase() !== username.toLowerCase()) return null;
  return { name: name!, rest: rest?.trim() ?? "" };
};

// The album a message update belongs to, or null.
const albumOfUpdate = (update: TelegramUpdate) => {
  const message = update.message;
  return message?.media_group_id === undefined
    ? null
    : `${message.chat.id}:${message.media_group_id}`;
};

// The task's line about one file the message carried; names and types are the sender's.
const fileLine = (note: FileNote, heard: ReadonlyMap<InboundFile, string | null>) => {
  if (note.kind === "too_large") return text.tooLarge(inlineUntrusted(note.name));
  if (note.kind === "failed") return text.notFetched(inlineUntrusted(note.name));
  const { file } = note;
  const name = inlineUntrusted(file.name);
  const size = file.bytes.byteLength;
  if (!file.voice) return text.attached(name, inlineUntrusted(file.mimeType), size);
  return heard.get(file) == null ? text.voiceUnheard(name, size) : text.voiceHeard(name, size);
};

export function createTelegram(host: TelegramHost) {
  const store = new TelegramStore(host.db);
  const intakePaused = () =>
    Boolean(host.db.prepare("SELECT 1 FROM company_intake WHERE paused=1").get());
  const codes = new TelegramClaimCodes(host.now);
  const challenges = new Map<string, Map<number, string>>();
  const clearPairing = (botId: string) => {
    challenges.delete(botId);
    codes.clear(botId);
  };
  type PollClock = { failedAt?: number; started: number; success: number | null };
  const loops = new Map<
    string,
    { controller: AbortController; done: Promise<void>; clock: PollClock }
  >();
  let serving: AbortSignal | null = null;

  const apiOf = (bot: TelegramBot): TelegramApi => telegramApi(bot.token, host.fetch, host.apiBase);
  const tasks = host.schedules;
  const isCompany = (bot: TelegramBot) => host.company?.policy(bot.botId)?.id === "team-assistant";
  // An album's messages, kept with the one that stands for it (the one with
  // the caption) while it is handled.
  const albums = new WeakMap<TelegramMessage, readonly TelegramMessage[]>();
  const albumOf = (message: TelegramMessage) => albums.get(message) ?? [message];
  const bringsFiles = (message: TelegramMessage) => albumOf(message).some(carriesFiles);

  const say = async (api: TelegramApi, chatId: number, message: string) => {
    await api.call("sendMessage", { chat_id: chatId, text: message });
  };

  // Markdown as Telegram HTML in parts Telegram takes, or one file when that
  // would be many parts; plain text when Telegram refuses the HTML.
  // In a group an answer replies to the message it answers, in its topic;
  // each part's id is reported once it went, also when a later part fails.
  const deliver = async (
    api: TelegramApi,
    chatId: number,
    markdown: string,
    place: Place | null = null,
    sent: (messageId: number) => void = () => {},
    title?: string,
    before: () => void = () => {},
  ): Promise<void> => {
    const heading = title === undefined ? "" : `<b>${escapeTelegramHtml(title)}</b>\n`;
    const chunks = chunkTelegramHtml(heading + markdownToTelegramHtml(markdown));
    if (title !== undefined) markdown = title + "\n" + markdown;
    if (chunks.length === 0) return;
    const where = placed(place);
    if (shouldAttachReplyDocument(markdown, chunks)) {
      before();
      const document = await api.upload<TelegramMessage>(
        "sendDocument",
        {
          chat_id: String(chatId),
          caption: escapeTelegramHtml(buildReplyDocumentSummary(markdown)),
          parse_mode: "HTML",
          ...Object.fromEntries(
            Object.entries(where).map(([name, value]) => [
              name,
              typeof value === "number" ? String(value) : JSON.stringify(value),
            ]),
          ),
        },
        { field: "document", name: "reply.md", content: markdown },
      );
      sent(document.message_id);
      return;
    }
    for (const chunk of chunks) {
      const params = { chat_id: chatId, ...where };
      let part: TelegramMessage;
      before();
      try {
        part = await api.call<TelegramMessage>("sendMessage", {
          ...params,
          text: chunk,
          parse_mode: "HTML",
          link_preview_options: { is_disabled: true },
        });
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.status !== 400) throw error;
        before();
        part = await api.call<TelegramMessage>("sendMessage", {
          ...params,
          text: stripTelegramHtml(chunk),
        });
      }
      sent(part.message_id);
    }
  };

  const bestEffort = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch {
      // Telegram may refuse a nicety (a typing sign, a reaction); the message itself went.
    }
  };

  // Leaving is not a nicety: a passing failure fails the update, which is
  // retried; Telegram refusing (the bot is no longer there) ends it.
  const leave = async (api: TelegramApi, chatId: number) => {
    try {
      await api.call("leaveChat", { chat_id: chatId });
    } catch (error) {
      if (!lasting(error)) throw error;
    }
  };

  // A message for the task: into the conversation's task while it is still
  // this bot's and open, otherwise into a new one.
  // A person's text is theirs, not the owner's: named as such and fenced.
  // In a group the conversation is a forum topic or a reply chain, and its
  // answers reply to the last message given to the task.
  // Its files (an album's too) go with it; what Telegram did not give, the
  // sender hears about once and the task reads about.
  const forward = async (
    bot: TelegramBot,
    message: TelegramMessage,
    body: string,
    person: Person | null,
    group: { key: string; title: string } | null = null,
  ) => {
    const key = group?.key ?? dmKey(bot.botId, message.chat.id);
    const parts = albumOf(message);
    const notes = parts.some(carriesFiles) ? await fetchFiles(apiOf(bot), parts) : [];
    const files = notes.flatMap((note) => (note.kind === "attached" ? [note.file] : []));
    if (notes.length > files.length) {
      const language = telegramText[telegramLanguage(person?.language ?? bot.owner!.language)];
      const line = notes.some((note) => note.kind === "too_large")
        ? language.fileTooLarge
        : language.fileFailed;
      // Marked once sent: a notice Telegram held back goes again with the retry.
      const told = `files:${message.chat.id}:${message.message_id}`;
      if (store.marks(bot.botId, told, host.now() - NOTICE_EVERY_MS) === 0) {
        const sent = await sayIn(apiOf(bot), message, line);
        count(bot.botId, told);
        // A reply to the notice stays in the conversation.
        if (group !== null) store.noteMessage(bot.botId, message.chat.id, sent, key, host.now());
      }
    }
    const heard = new Map<InboundFile, string | null>();
    for (const file of files) if (file.voice) heard.set(file, await host.transcribe(file));
    const words = [body, ...[...heard.values()].filter((said) => said !== null)]
      .filter((said) => said !== "")
      .join("\n");
    if (words === "" && files.length === 0) return;
    const cut = words.length > TEXT_MAX;
    const kept = cut ? words.slice(0, TEXT_MAX).replace(/[\uD800-\uDBFF]$/u, "") : words;
    // The title is the members' text: on a line of its own, never in the
    // line that says who wrote.
    const where = group === null ? [] : [text.groupTitle(inlineUntrusted(group.title))];
    if (isCompany(bot)) {
      const names = tasks.activeNames("telegram", bot.botId, String(message.chat.id));
      if (names.length) where.push(text.activeTasks(names.map((name) => inlineUntrusted(name))));
    }
    const full = [
      ...(person === null
        ? [
            group === null
              ? text.fromOwner(bot.owner!.name, message.message_id)
              : text.fromOwnerInGroup(bot.owner!.name, message.chat.id, message.message_id),
            ...where,
            ...(kept === "" ? [] : [kept]),
          ]
        : [
            group === null
              ? text.fromPerson(
                  inlineUntrusted(who(person.name, person.username)),
                  message.message_id,
                )
              : text.fromPersonInGroup(
                  inlineUntrusted(who(person.name, person.username)),
                  message.chat.id,
                  message.message_id,
                ),
            ...where,
            ...(kept === "" ? [] : [fenceQuotedText(kept)]),
          ]),
      ...(cut ? [text.cut(TEXT_MAX)] : []),
      ...notes.map((note) => fileLine(note, heard)),
    ].join("\n");
    const hash = inputHash(full);
    // The same message again (under a new update id, or after a restart that
    // came before the update was marked handled) is not handed over twice.
    if (store.wasDelivered(hash, bot.botId)) return;
    const results = tasks.results({ botId: bot.botId, key });
    const given = results === null ? full : `${full}\n\n${results.text}`;
    // A posted result may quote anyone.
    const ownWords =
      person === null &&
      !parts.some((part) => part.forward_origin !== undefined) &&
      results === null;
    for (const input of new Set([hash, inputHash(given)]))
      store.noteInput(
        input,
        bot.botId,
        key,
        host.now(),
        ownWords,
        message.from && personOf(message.from),
      );
    const linked = store.conversation(key);
    const stillLinked = () =>
      linked !== null &&
      host.botOfThread(linked.threadId) === bot.botId &&
      store.conversation(key)?.threadId === linked.threadId;
    // The task is checked again after the files went up: it may have moved meanwhile.
    const intoLinked = async () => {
      if (linked === null || !stillLinked() || !(await host.threadOpen(linked.threadId)))
        return false;
      if (!stillLinked()) return false;
      const attached = files.length === 0 ? [] : await host.attachTo(linked.threadId, files);
      if (!stillLinked()) return false;
      await host.sendToThread(linked.threadId, given, attached);
      store.touch(key, linked.threadId, host.now());
      return true;
    };
    if (!(await intoLinked())) {
      if (linked !== null) store.unlink(key);
      const named = kept === "" ? (files[0]?.name ?? "") : kept;
      const title = text.title(named.replace(/\s+/gu, " ").trim().slice(0, TITLE_MAX));
      const threadId = await host.startThread(bot.botId, given, title, files);
      store.link({ key, botId: bot.botId, chatId: message.chat.id, threadId }, host.now());
    }
    store.delivered(hash, bot.botId);
    results?.handed();
    if (group !== null) {
      for (const part of parts)
        store.noteMessage(bot.botId, message.chat.id, part.message_id, key, host.now());
      store.replyTo(key, message.message_id);
    }
    await bestEffort(
      apiOf(bot).call("sendChatAction", {
        chat_id: message.chat.id,
        action: "typing",
        ...(message.is_topic_message === true && { message_thread_id: message.message_thread_id }),
      }),
    );
  };

  // Everyone's menu, set each time polling starts, so a bot connected
  // before a new command gets it too.
  const publicMenu = async (api: TelegramApi) => {
    await bestEffort(api.call("setMyCommands", { commands: telegramText.en.commands }));
    await bestEffort(
      api.call("setMyCommands", { commands: telegramText.ru.commands, language_code: "ru" }),
    );
  };

  // The owner's own commands show in the menu of the owner's chat alone.
  const ownerMenu = (bot: TelegramBot, owner: { tgId: number; language: string }) =>
    bestEffort(
      apiOf(bot).call("setMyCommands", {
        commands: telegramText[telegramLanguage(owner.language)].ownerCommands,
        scope: { type: "chat", chat_id: owner.tgId },
      }),
    );

  // The hourly limits count in the database, so a restart keeps them.
  const counted = (botId: string, key: string) => store.marks(botId, key, host.now() - HOUR_MS);
  const count = (botId: string, key: string) =>
    store.mark(botId, key, host.now(), host.now() - HOUR_MS);

  const once = async (botId: string, key: string, work: () => Promise<void>) => {
    if (store.marks(botId, key, host.now() - NOTICE_EVERY_MS) > 0) return;
    count(botId, key);
    await work();
  };

  const startNew = async (bot: TelegramBot, message: TelegramMessage, rest: string) => {
    store.unlink(dmKey(bot.botId, message.chat.id));
    if (rest !== "" || bringsFiles(message)) return true;
    await bestEffort(
      apiOf(bot).call("setMessageReaction", {
        chat_id: message.chat.id,
        message_id: message.message_id,
        reaction: [{ type: "emoji", emoji: "👌" }],
      }),
    );
    return false;
  };

  // People the owner picked in Telegram's contact picker may write from now on.
  const addPeople = async (
    bot: TelegramBot,
    owner: { tgId: number; language: string },
    users: TelegramSharedUser[],
  ) => {
    const language = telegramText[telegramLanguage(owner.language)];
    for (const user of users) {
      if (user.user_id === owner.tgId) continue;
      const person = {
        tgId: user.user_id,
        name: sharedName(user),
        username: user.username ?? null,
      };
      if (!store.addPerson(bot.botId, owner.tgId, person, host.now())) return;
      await apiOf(bot).call("sendMessage", {
        chat_id: owner.tgId,
        text: language.added(who(person.name, person.username), bot.username),
        link_preview_options: { is_disabled: true },
        reply_markup: { remove_keyboard: true },
      });
    }
  };

  const onOwner = async (bot: TelegramBot, message: TelegramMessage, from: TelegramUser) => {
    const api = apiOf(bot);
    const owner = ownerOf(from);
    if (owner.name !== bot.owner?.name || owner.language !== bot.owner.language) {
      const relabel = owner.language !== bot.owner?.language;
      store.noteOwner(bot.botId, owner.name, owner.language);
      bot = { ...bot, owner };
      if (relabel) await ownerMenu(bot, owner);
    }
    const language = telegramText[telegramLanguage(owner.language)];
    const shared = message.users_shared;
    if (shared !== undefined) {
      if (shared.request_id === PICK_REQUEST) await addPeople(bot, owner, shared.users);
      return;
    }
    const body = message.text ?? message.caption ?? "";
    if (body === "" && !bringsFiles(message)) return;
    const command = commandOf(body, bot.username);
    if (command?.name === "start" || command?.name === "help") {
      await say(
        api,
        message.chat.id,
        language.help(host.botName(bot.botId), host.botRole(bot.botId)),
      );
      return;
    }
    if (command?.name === "stop") {
      await stopFrom(bot, message, dmKey(bot.botId, message.chat.id), from, language);
      return;
    }
    if (command?.name === "add") {
      await api.call("sendMessage", {
        chat_id: message.chat.id,
        text: language.choosePerson(host.botName(bot.botId)),
        reply_markup: {
          keyboard: [
            [
              {
                text: language.pickPerson,
                request_users: {
                  request_id: PICK_REQUEST,
                  user_is_bot: false,
                  max_quantity: 1,
                  request_name: true,
                  request_username: true,
                },
              },
            ],
          ],
          one_time_keyboard: true,
          resize_keyboard: true,
        },
      });
      return;
    }
    if (command?.name === "people") {
      const people = store.people(bot.botId);
      if (people.length === 0) {
        await say(api, message.chat.id, language.noPeople);
        return;
      }
      for (let first = 0; first < people.length; first += PEOPLE_PER_MESSAGE) {
        const some = people.slice(first, first + PEOPLE_PER_MESSAGE);
        await api.call("sendMessage", {
          chat_id: message.chat.id,
          text: [
            ...(first === 0 ? [language.people] : []),
            ...some.map((person) => `• ${who(person.name, person.username)}`),
          ].join("\n"),
          reply_markup: {
            inline_keyboard: some.map((person) => [
              { text: language.remove(person.name), callback_data: `r:${person.tgId}` },
            ]),
          },
        });
      }
      return;
    }
    if (command?.name === "new") {
      if (await startNew(bot, message, command.rest))
        await forward(bot, message, command.rest, null);
      return;
    }
    await forward(bot, message, body, null);
  };

  // Someone the owner let write: their own conversation, at most so many turns an hour.
  const onPerson = async (
    bot: TelegramBot,
    message: TelegramMessage,
    known: Person,
    from: TelegramUser,
  ) => {
    const api = apiOf(bot);
    const person = personOf(from);
    if (
      person.name !== known.name ||
      person.username !== known.username ||
      person.language !== known.language
    )
      store.notePerson(bot.botId, person);
    const language = telegramText[telegramLanguage(person.language)];
    const body = message.text ?? message.caption ?? "";
    if (body === "" && !bringsFiles(message)) return;
    const command = commandOf(body, bot.username);
    if (command?.name === "start" || command?.name === "help") {
      await say(
        api,
        message.chat.id,
        language.help(host.botName(bot.botId), host.botRole(bot.botId)),
      );
      return;
    }
    if (command?.name === "stop") {
      await stopFrom(bot, message, dmKey(bot.botId, message.chat.id), from, language);
      return;
    }
    if (await overLimit(bot, person, message, language.overLimit)) return;
    if (command?.name === "new") {
      if (!(await startNew(bot, message, command.rest))) return;
      await forward(bot, message, command.rest, person);
    } else await forward(bot, message, body, person);
    count(bot.botId, `turn:${person.tgId}`);
  };

  // A person's turns an hour count in their chat and in groups alike.
  const overLimit = async (
    bot: TelegramBot,
    person: Person,
    message: TelegramMessage,
    notice: string,
  ) => {
    if (counted(bot.botId, `turn:${person.tgId}`) < PERSON_MESSAGES_PER_HOUR) return false;
    await once(bot.botId, `limit:${person.tgId}:${message.chat.id}`, async () => {
      await sayIn(apiOf(bot), message, notice);
    });
    return true;
  };

  // A line in the chat the message came from; in a group, as a reply to it.
  const sayIn = async (api: TelegramApi, message: TelegramMessage, line: string) => {
    const sent = await api.call<TelegramMessage>("sendMessage", {
      chat_id: message.chat.id,
      text: line,
      ...(message.chat.type !== "private" &&
        placed({
          replyTo: message.message_id,
          topic: message.is_topic_message === true ? (message.message_thread_id ?? null) : null,
        })),
    });
    return sent.message_id;
  };

  // /stop: the task of this conversation stops its turn. The owner may stop
  // any; anyone else only the open turn of this conversation that they alone
  // wrote, and only their own queued messages are dropped; they hear nothing
  // otherwise. The answer is a nicety: a failed one never repeats the stop.
  const stopFrom = async (
    bot: TelegramBot,
    message: TelegramMessage,
    key: string,
    from: TelegramUser,
    language: (typeof telegramText)[keyof typeof telegramText],
  ) => {
    const answer = async (line: string) => {
      try {
        const sent = await sayIn(apiOf(bot), message, line);
        // A reply to the answer in a group goes on in the same chain.
        if (message.chat.type !== "private")
          store.noteMessage(bot.botId, message.chat.id, sent, key, host.now());
      } catch {
        // Telegram may refuse it; the stop itself is done.
      }
    };
    const linked = store.conversation(key);
    const threadId =
      linked !== null && host.botOfThread(linked.threadId) === bot.botId ? linked.threadId : null;
    if (threadId === null || !isRunning(await host.stops.status(threadId))) {
      await answer(language.nothingRunning);
      return;
    }
    const isOwner = from.id === bot.owner?.tgId;
    const writerOf = async () => {
      const writer = await turnWriter(threadId, bot.botId, { open: true });
      return writer !== null &&
        writer.conversation.key === key &&
        writer.requester.tgId === from.id &&
        allowedHere(writer.bot, writer.conversation.chatId, from.id)
        ? JSON.stringify(writer.requests)
        : null;
    };
    const turn = isOwner ? null : await writerOf();
    if (!isOwner && turn === null) return;
    const allowed = async () => {
      const current = store.bot(bot.botId);
      if (current?.token !== bot.token || store.conversation(key)?.threadId !== threadId)
        return false;
      if (host.botOfThread(threadId) !== bot.botId) return false;
      if (isOwner) return from.id === current.owner?.tgId;
      return from.id !== current.owner?.tgId && (await writerOf()) === turn;
    };
    const dropped = await stopTurn(
      host.stops,
      host.pluginId,
      threadId,
      (hash) =>
        store.conversationOfInput(hash, bot.botId) === key &&
        (isOwner || store.requesterOfInput(hash, bot.botId)?.tgId === from.id),
      allowed,
    );
    if (dropped !== null) await answer(language.stopped);
  };

  const groupTypes = new Set(["group", "supergroup"]);

  // Group access never adds a member to the private chat allowlist.
  const onGroup = async (bot: TelegramBot, message: TelegramMessage, from: TelegramUser) => {
    const api = apiOf(bot);
    const chatId = message.chat.id;
    const move = async (from: number, to: number) => {
      const language = languageOfChat(bot, from);
      for (const prompt of store.moveGroup(bot.botId, from, to))
        await closeMessage(bot, prompt, language.closed);
      tasks.moveChat("telegram", bot.botId, String(from), String(to));
    };
    if (message.migrate_from_chat_id !== undefined)
      await move(message.migrate_from_chat_id, chatId);
    if (message.migrate_to_chat_id !== undefined) {
      await move(chatId, message.migrate_to_chat_id);
      return;
    }
    // Telegram marks a mention and a command naming the bot itself; text that
    // only looks like one (an address, code) is not.
    const body = message.text ?? message.caption ?? "";
    const marks = (message.text !== undefined ? message.entities : message.caption_entities) ?? [];
    const handle = `@${bot.username}`.toLowerCase();
    const marked = (mark: TelegramEntity) =>
      body.slice(mark.offset, mark.offset + mark.length).toLowerCase();
    const mentions = marks
      .filter((mark) => mark.type === "mention" && marked(mark) === handle)
      .sort((a, b) => b.offset - a.offset);
    const said = mentions
      .reduce(
        (rest, mark) => `${rest.slice(0, mark.offset)} ${rest.slice(mark.offset + mark.length)}`,
        body,
      )
      .trim();
    const addressed =
      (body !== "" || bringsFiles(message)) &&
      (mentions.length > 0 ||
        marks.some(
          (mark) =>
            mark.type === "bot_command" && mark.offset === 0 && marked(mark).endsWith(handle),
        ) ||
        message.reply_to_message?.from?.id === bot.tgBotId);
    // A group the owner did not add is left as it joins. Should that notice
    // have been missed, the bot leaves once it is addressed there; Telegram's
    // own notes about members (also the one of the bot's joining, which may
    // come first) are not a reason.
    const group = store.group(bot.botId, chatId);
    if (group !== null && bot.owner === null) return;
    if (bot.owner === null || group === null) {
      if (addressed) await leave(api, chatId);
      return;
    }
    if (!addressed || host.now() - message.date * 1000 > STALE_GROUP_MS) return;
    const isOwner = from.id === bot.owner.tgId;
    const person = isOwner ? null : store.person(bot.botId, from.id);
    if (!isOwner && person === null && !host.allGroupMembers?.(bot.botId)) return;
    const current = isOwner ? null : personOf(from);
    if (
      person !== null &&
      current !== null &&
      (current.name !== person.name ||
        current.username !== person.username ||
        current.language !== person.language)
    )
      store.notePerson(bot.botId, current);
    const title = message.chat.title ?? group.title;
    if (title !== group.title) store.noteGroup(bot.botId, chatId, title);
    const language = languageOfChat(bot, from.id);
    const command = commandOf(said, bot.username);
    const topic =
      message.is_topic_message === true && message.message_thread_id !== undefined
        ? topicKey(bot.botId, chatId, message.message_thread_id)
        : message.chat.is_forum === true
          ? generalKey(bot.botId, chatId)
          : null;
    const replied = message.reply_to_message?.message_id;
    // /new alone ends the conversation it replies to; /new with a request
    // starts a chain of its own.
    const fresh = command?.name === "new" ? command.rest : null;
    const key =
      topic ??
      ((fresh !== null && fresh !== "") || replied === undefined
        ? null
        : store.conversationOfMessage(bot.botId, chatId, replied, host.now())) ??
      chainKey(bot.botId, chatId, message.message_id);
    if (
      (said === "" && !bringsFiles(message)) ||
      command?.name === "help" ||
      command?.name === "start"
    ) {
      const help = await sayIn(
        api,
        message,
        language.help(host.botName(bot.botId), host.botRole(bot.botId)),
      );
      store.noteMessage(bot.botId, chatId, help, key, host.now());
      return;
    }
    if (command?.name === "stop") {
      await stopFrom(bot, message, key, from, language);
      return;
    }
    if (current !== null && (await overLimit(bot, current, message, language.overLimit))) return;
    if (fresh !== null) {
      store.unlink(key);
      if (fresh === "" && !bringsFiles(message)) {
        await bestEffort(
          api.call("setMessageReaction", {
            chat_id: chatId,
            message_id: message.message_id,
            reaction: [{ type: "emoji", emoji: "👌" }],
          }),
        );
        return;
      }
    }
    await forward(bot, message, fresh ?? said, current, {
      key,
      title,
    });
    if (current !== null) count(bot.botId, `turn:${current.tgId}`);
  };

  // Only the owner adds the bot to a group; anyone else's group it leaves.
  const onMembership = async (
    bot: TelegramBot,
    member: NonNullable<TelegramUpdate["my_chat_member"]>,
  ) => {
    if (!groupTypes.has(member.chat.type)) {
      if (member.chat.type !== "private") await leave(apiOf(bot), member.chat.id);
      return;
    }
    const chatId = member.chat.id;
    const present = (state: TelegramChatMember) =>
      ["member", "administrator"].includes(state.status) ||
      (state.status === "restricted" && state.is_member !== false);
    // A new membership, or one that ended, drops what was kept of an earlier
    // one: a removal missed while the bot was offline must not admit a
    // stranger's re-adding.
    const joined = present(member.new_chat_member) && !present(member.old_chat_member);
    if (!present(member.new_chat_member) || joined) {
      const language = languageOfChat(bot, chatId);
      for (const prompt of store.leaveGroup(bot.botId, chatId))
        await closeMessage(bot, prompt, language.closed);
      tasks.forget("telegram", bot.botId, { chatId: String(chatId) });
      if (!joined) return;
    }
    if (store.group(bot.botId, chatId) !== null) return;
    const owner = bot.owner;
    if (
      !joined ||
      owner === null ||
      member.from.id !== owner.tgId ||
      !store.admitGroup(bot.botId, owner.tgId, chatId, member.chat.title ?? "", host.now())
    ) {
      await leave(apiOf(bot), chatId);
      return;
    }
    await say(
      apiOf(bot),
      chatId,
      telegramText[telegramLanguage(owner.language)].greeting(
        host.botName(bot.botId),
        bot.username,
        host.allGroupMembers?.(bot.botId),
      ),
    );
  };

  const onMessage = async (bot: TelegramBot, message: TelegramMessage) => {
    const from = message.from;
    if (from === undefined || from.is_bot) return;
    const api = apiOf(bot);
    if (message.contact && (message.chat.type !== "private" || bot.owner !== null)) return;
    if (groupTypes.has(message.chat.type)) return onGroup(bot, message, from);
    if (message.chat.type !== "private") {
      await leave(api, message.chat.id);
      return;
    }
    if (host.now() - message.date * 1000 > STALE_DM_MS) return;
    const language = telegramText[telegramLanguage(from.language_code)];
    if (bot.owner === null) {
      if (message.chat.id !== from.id) return;
      const claim = async () => {
        const owner = ownerOf(from);
        if (!store.claim(bot.botId, owner, bot.phoneHash)) return;
        clearPairing(bot.botId);
        await api.call("sendMessage", {
          chat_id: from.id,
          text: language.paired(host.botName(bot.botId)),
          ...(bot.phoneHash !== null && { reply_markup: { remove_keyboard: true } }),
        });
        await ownerMenu(bot, owner);
      };
      const requestContact = (line: string) =>
        api.call("sendMessage", {
          chat_id: from.id,
          text: line,
          reply_markup: {
            keyboard: [[{ text: language.sharePhone, request_contact: true }]],
            resize_keyboard: true,
            one_time_keyboard: true,
          },
        });
      if (message.contact) {
        const code = challenges.get(bot.botId)?.get(from.id);
        if (bot.phoneHash === null || !code) return;
        if (
          message.contact.user_id !== from.id ||
          phoneHash(bot.token, message.contact.phone_number) !== bot.phoneHash
        ) {
          await requestContact(language.mismatch);
          return;
        }
        if (codes.check(bot.botId, code) === "match") await claim();
        else await say(api, from.id, language.wrongCode);
        return;
      }
      const body = message.text ?? message.caption;
      if (body === undefined) return;
      const check = codes.check(bot.botId, body, bot.phoneHash === null);
      if (check === "match") {
        if (bot.phoneHash === null) await claim();
        else {
          const pending = challenges.get(bot.botId) ?? new Map<number, string>();
          pending.set(from.id, body.trim());
          challenges.set(bot.botId, pending);
          await requestContact(language.verifyPhone);
        }
      } else if (check === "wrong") {
        await say(api, message.chat.id, language.wrongCode);
      } else if (check === "not_a_guess") {
        await once(bot.botId, `not_set_up:${message.chat.id}`, () =>
          say(api, message.chat.id, language.notSetUp),
        );
      }
      return;
    }
    if (from.id === bot.owner.tgId) return onOwner(bot, message, from);
    const known = store.person(bot.botId, from.id);
    if (known !== null) return onPerson(bot, message, known, from);
    // A stop from someone without access is left unanswered, as in a group.
    if (commandOf(message.text ?? message.caption ?? "", bot.username)?.name === "stop") return;
    const owner = bot.owner;
    await once(bot.botId, `stranger:${message.chat.id}`, async () => {
      const hold = accessHold(store.accessRequest(bot.botId, from.id), host.now());
      await api.call("sendMessage", {
        chat_id: message.chat.id,
        text: language.stranger(owner.name),
        ...((hold === null || hold === "undelivered") && {
          reply_markup: {
            inline_keyboard: [
              [
                {
                  text: language.requestAccess,
                  callback_data: `q:${pairingOf({ ...bot, owner })}`,
                },
              ],
            ],
          },
        }),
      });
    });
  };

  // The owner's chat reads in the owner's language, a person's in theirs.
  const languageOfChat = (bot: TelegramBot, chatId: number) =>
    telegramText[
      telegramLanguage(
        chatId === bot.owner?.tgId
          ? bot.owner.language
          : (store.person(bot.botId, chatId)?.language ?? bot.owner?.language),
      )
    ];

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

  // The owner takes a person off the list: their conversation ends with it.
  const onRemove = async (bot: TelegramBot, query: TelegramCallbackQuery, tgId: number) => {
    const language = languageOfChat(bot, query.from.id);
    const removed = store.removePerson(bot.botId, tgId);
    if (removed !== null) {
      tasks.forget("telegram", bot.botId, { requesterId: String(tgId) });
      const theirs = telegramText[telegramLanguage(removed.person.language || bot.owner?.language)];
      for (const prompt of removed.prompts) await closeMessage(bot, prompt, theirs.closed);
    }
    if (removed === null || query.message === undefined) {
      await bestEffort(
        apiOf(bot).call("answerCallbackQuery", {
          callback_query_id: query.id,
          text: language.closed,
        }),
      );
      return;
    }
    await bestEffort(
      apiOf(bot).call("editMessageText", {
        chat_id: query.message.chat.id,
        message_id: query.message.message_id,
        text: language.removed(removed.person.name),
      }),
    );
    await bestEffort(apiOf(bot).call("answerCallbackQuery", { callback_query_id: query.id }));
  };

  const takeButtonsOff = (
    bot: TelegramBot,
    message: { message_id: number; chat: { id: number } },
  ) =>
    bestEffort(
      apiOf(bot).call("editMessageReplyMarkup", {
        chat_id: message.chat.id,
        message_id: message.message_id,
      }),
    );

  // The owner's message links the very account Allow would add. Only a link
  // through the account's id does: a handle can change hands meanwhile.
  const namesAccount = (sent: TelegramMessage, request: AccessRequest) =>
    (sent.entities ?? []).some(
      (entity) => entity.type === "text_mention" && entity.user?.id === request.tgUserId,
    );

  // A stranger asks the owner from the note in their own chat. Only a request
  // whose message Telegram took is confirmed to them; one that did not reach
  // the owner goes again on the next press.
  const onAsk = async (
    bot: TelegramBot & { owner: NonNullable<TelegramBot["owner"]> },
    query: TelegramCallbackQuery,
    pairing: string,
  ) => {
    const { owner } = bot;
    const from = query.from;
    const note = query.message;
    const language = telegramText[telegramLanguage(from.language_code)];
    const answer = (line?: string) =>
      bestEffort(
        apiOf(bot).call("answerCallbackQuery", {
          callback_query_id: query.id,
          ...(line !== undefined && { text: line }),
        }),
      );
    if (note === undefined || note.chat.id !== from.id || from.is_bot || from.id === owner.tgId)
      return answer();
    if (store.person(bot.botId, from.id) !== null) return answer(language.closed);
    const now = host.now();
    const hold =
      pairing === pairingOf(bot)
        ? accessHold(store.accessRequest(bot.botId, from.id), now)
        : "stale";
    if (hold === "stale" || hold === "declined") {
      await takeButtonsOff(bot, note);
      return answer(language.closed);
    }
    if (hold === "delivered") return answer(language.requestSent(owner.name));
    if (counted(bot.botId, "access") >= ACCESS_REQUESTS_PER_HOUR) return answer(language.overLimit);
    const hidden = () => {
      store.dropUnsent(bot.botId, from.id);
      return answer(language.hiddenAccount(owner.name));
    };
    // The owner tells the account apart only by the link, which Telegram
    // drops when the person hides forwarded messages.
    const chat = await apiOf(bot)
      .call<{ has_private_forwards?: boolean }>("getChat", { chat_id: from.id })
      .catch(() => null);
    if (chat?.has_private_forwards === true) return hidden();
    if (hold === null) {
      const made = store.requestAccess({
        id: randomBytes(8).toString("hex"),
        botId: bot.botId,
        ownerTgId: owner.tgId,
        person: personOf(from),
        at: now,
      });
      if (!made) return answer(language.closed);
    }
    const request = store.accessRequest(bot.botId, from.id)!;
    const ownerLanguage = telegramText[telegramLanguage(owner.language)];
    const name = `<a href="tg://user?id=${request.tgUserId}">${escapeTelegramHtml(request.name)}</a>`;
    const html = ownerLanguage.asksAccess(
      request.username === null ? name : `${name} (@${escapeTelegramHtml(request.username)})`,
      escapeTelegramHtml(host.botName(bot.botId)),
    );
    const sent = await apiOf(bot).call<TelegramMessage>("sendMessage", {
      chat_id: owner.tgId,
      text: html,
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      reply_markup: {
        inline_keyboard: [
          [
            { text: ownerLanguage.allowAccess, callback_data: `ga:${request.id}` },
            { text: ownerLanguage.declineAccess, callback_data: `gd:${request.id}` },
          ],
        ],
      },
    });
    count(bot.botId, "access");
    if (!namesAccount(sent, request)) {
      await bestEffort(
        apiOf(bot).call("deleteMessage", { chat_id: owner.tgId, message_id: sent.message_id }),
      );
      return hidden();
    }
    store.deliveredAccess(request.id, sent.message_id, html);
    await bestEffort(
      apiOf(bot).call("editMessageText", {
        chat_id: note.chat.id,
        message_id: note.message_id,
        text: `${language.stranger(owner.name)}\n\n${language.requestSent(owner.name)}`,
      }),
    );
    await answer(language.requestSent(owner.name));
  };

  // The owner answers a request on its own message, while it is open.
  const onDecide = async (
    bot: TelegramBot & { owner: NonNullable<TelegramBot["owner"]> },
    query: TelegramCallbackQuery & { message: NonNullable<TelegramCallbackQuery["message"]> },
    allow: boolean,
    id: string,
  ) => {
    const { owner } = bot;
    const language = telegramText[telegramLanguage(owner.language)];
    const now = host.now();
    const request = allow
      ? store.grantAccess(bot.botId, id, owner.tgId, query.message.message_id, now)
      : store.declineAccess(bot.botId, id, owner.tgId, query.message.message_id, now);
    const answer = (line?: string) =>
      bestEffort(
        apiOf(bot).call("answerCallbackQuery", {
          callback_query_id: query.id,
          ...(line !== undefined && { text: line }),
        }),
      );
    if (request === null) {
      await takeButtonsOff(bot, query.message);
      return answer(language.closed);
    }
    const name = displayName(query.from);
    await bestEffort(
      apiOf(bot).call("editMessageText", {
        chat_id: owner.tgId,
        message_id: query.message.message_id,
        text: `${request.ownerHtml ?? ""}\n\n${escapeTelegramHtml(
          allow ? language.allowedBy(name) : language.deniedBy(name),
        )}`,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
      }),
    );
    if (allow) {
      const theirs = telegramText[telegramLanguage(request.language || owner.language)];
      await bestEffort(say(apiOf(bot), request.tgUserId, theirs.accessGiven(owner.name)));
    }
    await answer();
  };

  // A button answers the request in the task, once: an approval only for the
  // owner, a question for whoever it was asked in whose chat.
  const onPress = async (bot: TelegramBot, query: TelegramCallbackQuery) => {
    const answer = (line?: string) =>
      bestEffort(
        apiOf(bot).call("answerCallbackQuery", {
          callback_query_id: query.id,
          ...(line !== undefined && { text: line }),
        }),
      );
    if (bot.owner === null) return answer();
    const owned = { ...bot, owner: bot.owner };
    const data = query.data ?? "";
    const task = /^t([ads]):([a-f0-9]{32})$/u.exec(data);
    if (task) {
      if (query.from.id !== bot.owner.tgId || query.message === undefined) return answer();
      const at = {
        chatId: String(query.message.chat.id),
        messageId: String(query.message.message_id),
      };
      let stands = true;
      try {
        stands = await tasks.press("telegram", bot.botId, at, task[1] as CardAction, task[2]!);
      } finally {
        await answer(stands ? undefined : languageOfChat(bot, query.from.id).closed);
      }
      return;
    }
    const action = OUTWARD_PRESS.exec(query.data ?? "");
    if (action) {
      const answered = answer();
      await outward.press(bot, query, personOf(query.from), action[1] === "a", action[2]!);
      return answered;
    }
    const ask = ASK.exec(query.data ?? "");
    if (ask !== null) return onAsk(owned, query, ask[1]!);
    const decide = DECIDE.exec(query.data ?? "");
    if (decide !== null) {
      const message = query.message;
      if (message?.chat.id !== query.from.id) return answer();
      // A former owner's message from before the bot was paired again.
      if (query.from.id !== bot.owner.tgId) {
        await takeButtonsOff(bot, message);
        return answer(telegramText[telegramLanguage(query.from.language_code)].closed);
      }
      return onDecide(owned, { ...query, message }, decide[1] === "a", decide[2]!);
    }
    const isOwner = query.from.id === bot.owner.tgId;
    const remove = REMOVE.exec(query.data ?? "");
    if (remove !== null) {
      if (!isOwner || query.message?.chat.id !== bot.owner.tgId) return answer();
      return onRemove(bot, query, Number(remove[1]));
    }
    const press = PRESS.exec(query.data ?? "");
    if (press === null) return answer();
    const chat = query.message?.chat;
    const inOpenGroup =
      chat !== undefined &&
      groupTypes.has(chat.type) &&
      host.allGroupMembers?.(bot.botId) &&
      store.group(bot.botId, chat.id) !== null;
    if (!isOwner && !inOpenGroup && store.person(bot.botId, query.from.id) === null)
      return answer();
    const language = languageOfChat(bot, query.from.id);
    const prompt = store.prompt(press[1]!);
    const choice = prompt?.choices[Number(press[2])];
    if (
      prompt === null ||
      choice === undefined ||
      prompt.botId !== bot.botId ||
      query.message?.message_id !== prompt.messageId ||
      query.message.chat.id !== prompt.chatId ||
      !(
        isOwner ||
        (choice.outcome === "chosen" &&
          (prompt.chatId === query.from.id || store.group(bot.botId, prompt.chatId) !== null))
      ) ||
      host.botOfThread(prompt.threadId) !== bot.botId ||
      !store.closePrompt(prompt.id)
    )
      return answer(language.closed);
    // bb takes the same answer again without a word: one given in 1ma is told so.
    const before = await host
      .interactionStatus(prompt.threadId, prompt.interactionId)
      .catch(() => "pending");
    if (before !== "pending") {
      await closeMessage(
        bot,
        prompt,
        answeredElsewhere(before) ? language.answeredIn1ma : language.closed,
      );
      return answer(language.closed);
    }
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
        : choice.outcome === "allowedInTask"
          ? language.allowedInTaskBy(name)
          : choice.outcome === "denied"
            ? language.deniedBy(name)
            : language.chosenBy(choice.label, name),
    );
    await answer();
  };

  // An album's updates come as one: its messages go to the task together.
  const onUpdates = async (bot: TelegramBot, unit: readonly TelegramUpdate[]) => {
    if (unit.length === 1) return onUpdate(bot, unit[0]!);
    const parts = unit.flatMap((update) => (update.message === undefined ? [] : [update.message]));
    const lead = parts.find((part) => part.caption !== undefined) ?? parts[0];
    if (lead === undefined) return;
    albums.set(lead, parts);
    await onMessage(bot, lead);
  };

  const onUpdate = async (bot: TelegramBot, update: TelegramUpdate) => {
    if (update.message !== undefined) await onMessage(bot, update.message);
    if (update.callback_query !== undefined) await onPress(bot, update.callback_query);
    if (update.my_chat_member !== undefined) await onMembership(bot, update.my_chat_member);
  };

  const stopped = (botId: string, token: string, state: "token_revoked" | "token_in_use") => {
    if (!store.setState(botId, token, state)) return;
    tasks.forget("telegram", botId);
    host.warn(`The Telegram bot of bot ${botId} stopped: ${state}`);
  };

  // Long polling for one bot until it is disconnected, its token stops
  // working or the plugin stops. Telegram forgets an update only once the
  // next poll starts after it, so polling goes on after an update only once
  // it was handled.
  const poll = async (botId: string, signal: AbortSignal, clock: PollClock) => {
    let backoff = BACKOFF_MIN_MS;
    const failing = new Set<number>();
    const wait = async (error: unknown) => {
      const after = error instanceof TelegramApiError ? error.retryAfterSeconds : null;
      await host.sleep(after !== null ? after * 1000 : backoff, signal);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    };
    const first = store.bot(botId);
    if (first !== null) await publicMenu(apiOf(first));
    if (first?.owner != null) await ownerMenu(first, first.owner);
    while (!signal.aborted) {
      const bot = store.bot(botId);
      if (bot === null || !POLLED_STATES.includes(bot.state)) return;
      const fetchUpdates = async (timeout: number) => {
        const batch = await apiOf(bot).call<TelegramUpdate[]>(
          "getUpdates",
          {
            offset: bot.offset,
            timeout,
            allowed_updates: ["message", "my_chat_member", "callback_query"],
          },
          signal,
        );
        delete clock.failedAt;
        clock.success = host.now();
        return batch;
      };
      let updates: TelegramUpdate[];
      try {
        await outward.refresh(bot);
        if (signal.aborted) return;
        updates = await fetchUpdates(LONG_POLL_SECONDS);
        // Telegram sends an album as one message per file, moments apart.
        // When the updates end inside one, the same updates are asked for
        // again a little later, so the album reaches the task whole.
        for (
          let waits = 0;
          waits < ALBUM_WAITS && updates.length > 0 && albumOfUpdate(updates.at(-1)!) !== null;
          waits += 1
        ) {
          await host.sleep(ALBUM_WAIT_MS, signal);
          const again = await fetchUpdates(0);
          if (again.length <= updates.length) break;
          updates = again;
        }
        // A full page holds no more: an album it ends in waits for the next
        // poll, which starts at its first part.
        const tail = updates.length >= UPDATES_PAGE ? albumOfUpdate(updates.at(-1)!) : null;
        if (tail !== null) {
          let start = updates.length;
          while (start > 0 && albumOfUpdate(updates[start - 1]!) === tail) start -= 1;
          if (start > 0) updates = updates.slice(0, start);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TelegramApiError && error.method === "getUpdates")
          clock.failedAt = host.now();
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
      const units: TelegramUpdate[][] = [];
      for (const update of updates) {
        const last = units.at(-1);
        const album = albumOfUpdate(update);
        if (album !== null && last !== undefined && albumOfUpdate(last[0]!) === album)
          last.push(update);
        else units.push([update]);
      }
      let failed = false;
      for (const unit of units) {
        const update = unit[0]!;
        const current = store.bot(botId);
        if (signal.aborted || current === null || current.token !== bot.token) return;
        const fresh = unit.filter((each) => !store.seen(botId, each.update_id));
        if (fresh.length === 0) {
          for (const each of unit) store.handled(botId, each.update_id);
          continue;
        }
        try {
          await onUpdates(current, fresh);
        } catch (error) {
          const reason =
            current.phoneHash !== null || update.message?.contact
              ? "enrollment failed"
              : error instanceof Error
                ? error.message
                : String(error);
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
          const from = message?.from;
          if (
            error instanceof BotsError &&
            message !== undefined &&
            from !== undefined &&
            current.owner !== null &&
            (message.chat.type === "private" || store.group(botId, message.chat.id) !== null) &&
            (from.id === current.owner.tgId ||
              store.person(botId, from.id) !== null ||
              (groupTypes.has(message.chat.type) && host.allGroupMembers?.(botId)))
          ) {
            const line = isCompany(current)
              ? telegramText[telegramLanguage(from.language_code)].companyFailed
              : languageOfChat(current, from.id).startFailed;
            await bestEffort(sayIn(apiOf(current), message, line));
          }
        }
        failing.delete(update.update_id);
        if (store.bot(botId)?.token !== bot.token) return;
        for (const each of unit) store.handled(botId, each.update_id);
      }
      if (!failed) backoff = BACKOFF_MIN_MS;
    }
  };

  const startLoop = (botId: string) => {
    if (serving === null || serving.aborted || loops.has(botId) || intakePaused()) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([serving, controller.signal]);
    const clock: PollClock = { started: host.now(), success: null };
    const done = poll(botId, signal, clock)
      .catch((error: unknown) =>
        host.warn(
          `Telegram polling of bot ${botId} stopped: ${error instanceof Error ? error.message : String(error)}`,
        ),
      )
      .finally(() => {
        if (loops.get(botId)?.controller === controller) loops.delete(botId);
      });
    loops.set(botId, { controller, done, clock });
  };

  const stopLoop = async (botId: string) => {
    const loop = loops.get(botId);
    if (loop === undefined) return;
    loop.controller.abort();
    loops.delete(botId);
    await loop.done;
  };

  // A resume must wait for the previous long poll to finish aborting.
  let intakeTransition = Promise.resolve();
  const transition = <T>(fn: () => Promise<T>) => {
    const result = intakeTransition.then(fn);
    intakeTransition = result.then(
      () => {},
      () => {},
    );
    return result;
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
    let requesterLanguage: string | undefined;
    const key = chatConversationOf(requests, host.pluginId, (hash) => {
      requesterLanguage ??= store.requesterOfInput(hash, botId)?.language;
      return store.conversationOfInput(hash, botId);
    });
    if (key === null) return null;
    const conversation = store.conversation(key);
    if (conversation?.threadId !== threadId || host.botOfThread(threadId) !== botId) return null;
    const current = store.bot(botId);
    if (current === null || current.token !== bot.token) return null;
    return { bot: current, conversation, requesterLanguage };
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
        const language = languageOfChat(bot, prompt.chatId);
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
      // bb tells of no answer given in 1ma; a new request is the next sign of one.
      await settle(threadId);
      const found = await answering(threadId, { turnId: request.turnId });
      if (found?.bot.owner == null) return;
      const { bot, conversation } = found;
      const owner = found.bot.owner;
      // A person's or a group's conversation: its questions are asked there,
      // anything for the owner goes to the owner's chat saying where it came from.
      const group = store.group(bot.botId, conversation.chatId);
      const person =
        conversation.chatId === owner.tgId || group !== null
          ? null
          : store.person(bot.botId, conversation.chatId);
      if (conversation.chatId !== owner.tgId && person === null && group === null) return;
      const elsewhere = person !== null || group !== null;
      const botName = host.botName(bot.botId);
      // Only what goes to the owner has words of 1ma; a question is the agent's own text.
      const language = telegramLanguage(owner.language);
      const prompt = promptOf(request.payload, botName, language);
      if (prompt === null) return;
      const toOwner = prompt.forOwner || (elsewhere && prompt.kind === "in1ma");
      const id = randomBytes(8).toString("hex");
      const buttons =
        prompt.kind === "buttons"
          ? prompt.choices.map((choice, index) => ({
              text: choice.label,
              callback_data: `p:${id}:${index}`,
            }))
          : [];
      const html = [
        prompt.kind === "buttons"
          ? prompt.html
          : escapeTelegramHtml(
              telegramText[language].answerIn1ma(botName, await host.threadTitle(threadId)),
            ),
        ...(toOwner && person !== null
          ? [escapeTelegramHtml(telegramText[language].fromConversation(person.name))]
          : []),
        ...(toOwner && group !== null
          ? [escapeTelegramHtml(telegramText[language].fromGroup(group.title))]
          : []),
      ].join("\n\n");
      const chatId = toOwner ? owner.tgId : conversation.chatId;
      // The title was awaited. The task or pairing may have changed.
      const current = store.bot(bot.botId);
      if (
        host.botOfThread(threadId) !== bot.botId ||
        store.conversation(conversation.key)?.threadId !== threadId ||
        current?.connectedAt !== bot.connectedAt ||
        current.token !== bot.token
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
          ...(!toOwner && placed(placeOf(bot, conversation))),
          ...(buttons.length > 0 && {
            reply_markup: {
              // Allow and Deny side by side; a third button's longer words
              // would be cut in one row, so three go one under another.
              inline_keyboard:
                toOwner && buttons.length <= 2 ? [buttons] : buttons.map((button) => [button]),
            },
          }),
        });
        store.setPromptMessage(id, sent.message_id);
        if (!toOwner) noteSent(bot, conversation, [sent.message_id]);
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
      const { bot, conversation } = found;
      await deliver(apiOf(bot), conversation.chatId, lastText, placeOf(bot, conversation), (id) =>
        noteSent(bot, conversation, [id]),
      );
    });

  const onFailed = (threadId: string) =>
    reported(threadId, async () => {
      await settle(threadId);
      const found = await answering(threadId, { ended: false });
      if (found === null) return;
      const { bot, conversation } = found;
      const language = languageOfChat(bot, conversation.chatId);
      const sent = await apiOf(bot).call<TelegramMessage>("sendMessage", {
        chat_id: conversation.chatId,
        text: isCompany(bot)
          ? telegramText[telegramLanguage(found.requesterLanguage || bot.owner?.language)]
              .companyFailed
          : language.taskFailed,
        ...placed(placeOf(bot, conversation)),
      });
      noteSent(bot, conversation, [sent.message_id]);
    });

  // In a group: a reply to the last message given to the task, in its topic.
  const placeOf = (bot: TelegramBot, conversation: Conversation): Place | null =>
    store.group(bot.botId, conversation.chatId) === null
      ? null
      : { replyTo: conversation.replyTo ?? null, topic: topicOf(conversation.key) };

  // What the bot said in a group: a reply to it continues the conversation.
  const noteSent = (bot: TelegramBot, conversation: Conversation, ids: number[]) => {
    if (store.group(bot.botId, conversation.chatId) === null) return;
    for (const id of ids)
      store.noteMessage(bot.botId, conversation.chatId, id, conversation.key, host.now());
  };

  const outward = outwardActions(
    host,
    store,
    apiOf,
    (bot, conversation) => placed(placeOf(bot, conversation)),
    noteSent,
  );
  // A file the task made: to the conversation and person of its current
  // turn, placed like a text answer; a linked task's other turns send none.
  const allowedHere = chatAllowed(host, store);
  // Telegram's refusal for the agent: its code and its own description.
  const refusal = (error: TelegramApiError) =>
    new BotsError(
      "conflict",
      text.sendFailed(
        error.status === null ? error.description : `${error.status} ${error.description}`,
      ),
    );
  tasks.use(
    telegramSchedules(host, store, {
      apiOf,
      placed: (key) => placed({ replyTo: null, topic: topicOf(key) }),
      deliver: (bot, conversation, title, markdown, sends) =>
        deliver(
          apiOf(bot),
          conversation.chatId,
          markdown,
          { replyTo: null, topic: topicOf(conversation.key) },
          (id) => {
            sends.sent();
            noteSent(bot, conversation, [id]);
          },
          title,
          sends.before,
        ),
      noteSent,
      refusal,
      failedLine: (bot, chatId) => languageOfChat(bot, chatId).taskFailed,
    }),
  );
  // A caption as Telegram HTML, like a reply; plain when the HTML is too long.
  const captionOf = (caption: string | null): Record<string, string> => {
    if (caption === null) return {};
    const html = markdownToTelegramHtml(caption);
    return html.length <= CAPTION_LIMIT ? { caption: html, parse_mode: "HTML" } : { caption };
  };
  const sendFile = async (bot: TelegramBot, chatId: number, place: Place | null, file: OutFile) => {
    try {
      const document = await apiOf(bot).upload<TelegramMessage>(
        "sendDocument",
        {
          chat_id: String(chatId),
          ...captionOf(file.caption),
          ...Object.fromEntries(
            Object.entries(placed(place)).map(([name, value]) => [
              name,
              typeof value === "number" ? String(value) : JSON.stringify(value),
            ]),
          ),
        },
        { field: "document", name: file.name, content: file.bytes, mimeType: file.mimeType },
      );
      return document.message_id;
    } catch (error) {
      if (error instanceof TelegramApiError) throw refusal(error);
      throw error;
    }
  };
  // The conversation of the task's current turn and its one writer, while
  // that writer may still write there; null otherwise.
  const turnWriter = async (threadId: string, botId: string, pick: TurnPick = { ended: false }) => {
    const source = await telegramSource(host, store, threadId, botId, pick);
    const current = store.bot(botId);
    if (
      !source ||
      host.botOfThread(threadId) !== botId ||
      !current ||
      !allowedHere(current, source.conversation.chatId, source.requester.tgId)
    )
      return null;
    return { bot: current, ...source };
  };

  const files: FileChannel = {
    name: "telegram",
    async target(threadId, botId): Promise<FileTarget> {
      const bot = store.bot(botId);
      if (bot === null) return { kind: "absent" };
      if (store.conversationOfThread(threadId, botId) === null) {
        const task = tasks.destination(threadId);
        if (task === undefined) return { kind: "unlinked" };
        if (task === null) return { kind: "refused" };
        if (task.channel !== "telegram") return { kind: "unlinked" };
        const { key } = task.place;
        const conversation = { botId, key, chatId: Number(task.place.chatId), threadId };
        return {
          kind: "chat",
          where: `telegram:${conversation.key}`,
          send: async (file) => {
            const place = { replyTo: null, topic: topicOf(key) };
            const id = await sendFile(bot, conversation.chatId, place, file);
            noteSent(bot, conversation, [id]);
          },
        };
      }
      const writer = await turnWriter(threadId, botId);
      if (writer === null) return { kind: "refused" };
      const { bot: current, conversation, requester } = writer;
      return {
        kind: "chat",
        where: `telegram:${conversation.key}:${requester.tgId}`,
        send: async (file) => {
          const id = await sendFile(
            current,
            conversation.chatId,
            placeOf(current, conversation),
            file,
          );
          noteSent(current, conversation, [id]);
        },
      };
    },
    toOwner(_threadId, botId) {
      const bot = store.bot(botId);
      const owner = bot?.owner;
      if (bot === null || !owner || bot.state !== "connected") return null;
      return {
        where: `owner:${owner.tgId}`,
        send: async (file) => {
          await sendFile(bot, owner.tgId, null, file);
        },
      };
    },
  };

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

  const connecting = new Set<string>();
  const connect = async (botId: string, content: string, threadId: string | null) => {
    if (connecting.has(botId) || (threadId === null && store.bot(botId) !== null))
      throw new BotsError("conflict", packageText.alreadyConnected);
    connecting.add(botId);
    try {
      const parsed = parseHandoff(
        content,
        threadId === null ? [TOKEN_NAME, PHONE_NAME] : [TOKEN_NAME],
      );
      if (!parsed.ok) throw new BotsError("invalid", text.notFresh);
      const token = parsed.values.get(TOKEN_NAME)!.trim();
      if (!TOKEN.test(token)) throw new BotsError("invalid", text.badToken);
      const hash = threadId === null ? phoneHash(token, parsed.values.get(PHONE_NAME)!) : null;
      if (threadId === null && hash === null)
        throw new BotsError("invalid", packageText.invalidForm);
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
      if (threadId !== null) await stopLoop(botId);
      // The bot may have been deleted or the task moved while Telegram answered.
      if (threadId !== null && host.botOfThread(threadId) !== botId)
        throw new BotsError("conflict", text.reassigned);
      // The same Telegram bot paired again: the former owner's menu goes.
      const before = store.bot(botId);
      if (before?.owner != null && before.tgBotId === me.id)
        await bestEffort(
          api.call("deleteMyCommands", { scope: { type: "chat", chat_id: before.owner.tgId } }),
        );
      const username = me.username ?? String(me.id);
      requireStart(botId);
      if (threadId === null && store.bot(botId) !== null)
        throw new BotsError("conflict", packageText.alreadyConnected);
      store.connect({
        botId,
        phoneHash: hash,
        tgBotId: me.id,
        username,
        token,
        offset: 0,
        at: host.now(),
      });
      tasks.forget("telegram", botId);
      clearPairing(botId);
      const code = codes.current(botId);
      startLoop(botId);
      return { username, pairCode: code };
    } finally {
      connecting.delete(botId);
    }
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
      const { username, pairCode } = await connect(botId, content, threadId);
      return JSON.stringify({ username, pairCode, next: text.connected(username, pairCode) });
    } finally {
      if (!unwritten && !removed) await host.removeFile(handoff.file);
    }
  };

  const tools: TelegramTool[] = [
    tool({
      name: "bot_propose_task",
      description: packageText.taskTool,
      parameters: proposedTask,
      execute: (input, ctx) =>
        tasks.propose(ctx.threadId, host.requireBot(ctx.threadId), proposedTask.parse(input)),
    }),
    tool({
      name: proposalTools.email,
      description: outwardAgentText.email,
      parameters: email,
      execute: (input, ctx) =>
        outward.propose(ctx.threadId, { kind: "email", ...email.parse(input) }),
    }),
    tool({
      name: proposalTools.webhook,
      description: outwardAgentText.webhook,
      parameters: webhook,
      execute: (input, ctx) =>
        outward.propose(ctx.threadId, { kind: "webhook", ...webhook.parse(input) }),
    }),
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
        const ownerAsks = await host.mayConfirm(ctx.threadId);
        const pairCode =
          bot.state === "waiting_for_pair" && ownerAsks ? codes.current(botId) : undefined;
        return JSON.stringify({
          connected: true,
          username: bot.username,
          state: bot.state,
          owner: bot.owner?.name ?? null,
          connectedAt: new Date(bot.connectedAt).toISOString(),
          ...(pairCode !== undefined && { pairCode }),
          ...(ownerAsks && {
            people: store
              .people(botId)
              .map((person) => ({ name: person.name, username: person.username })),
          }),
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
        if (bot.owner !== null)
          await bestEffort(
            apiOf(bot).call("deleteMyCommands", {
              scope: { type: "chat", chat_id: bot.owner.tgId },
            }),
          );
        store.forget(botId);
        tasks.forget("telegram", botId);
        clearPairing(botId);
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
        if (tasks.postsItself(ctx.threadId))
          throw new BotsError("conflict", agentText.routines.postedToChat);
        const bot = connectedBot(botId);
        if (bot.owner === null) throw new BotsError("conflict", text.noOwner);
        if (bot.state !== "connected") throw new BotsError("conflict", text.stopped(bot.state));
        if (counted(botId, "send") >= SENDS_PER_HOUR)
          throw new BotsError("conflict", text.overLimit);
        count(botId, "send");
        try {
          await deliver(apiOf(bot), bot.owner.tgId, message);
        } catch (error) {
          if (error instanceof TelegramApiError) throw refusal(error);
          throw error;
        }
        return JSON.stringify({ sent: true });
      },
    }),
  ];

  return {
    tools,
    files,
    intakePaused,
    setIntake: (paused: boolean) =>
      transition(async () => {
        host.db.prepare("UPDATE company_intake SET paused=?").run(Number(paused));
        if (paused) await Promise.all([...loops.keys()].map(stopLoop));
        else for (const bot of store.polled()) startLoop(bot.botId);
        return { paused };
      }),
    reenroll: (botId: string, content: string) =>
      transition(async () => {
        const bot = connectedBot(botId);
        const parsed = parseHandoff(content, [PHONE_NAME]);
        const hash = parsed.ok ? phoneHash(bot.token, parsed.values.get(PHONE_NAME)!) : null;
        if (hash === null) throw new BotsError("invalid", packageText.invalidForm);
        if (connecting.has(botId) || !POLLED_STATES.includes(bot.state))
          throw new BotsError("conflict", packageText.notWaiting);
        connecting.add(botId);
        try {
          await stopLoop(botId);
          store.reenroll(botId, bot.token, hash, host.now());
          const previous = codes.current(botId);
          clearPairing(botId);
          while (codes.current(botId) === previous) codes.clear(botId);
          return { pairCode: codes.current(botId) };
        } finally {
          connecting.delete(botId);
          startLoop(botId);
        }
      }),
    health() {
      const paused = intakePaused();
      const now = host.now();
      return host.db
        .prepare<[], { botId: string }>("SELECT bot_id AS botId FROM telegram_bots")
        .all()
        .map(({ botId }) => {
          const clock = loops.get(botId)?.clock;
          if (paused) return { botId, state: "paused", ageSeconds: 0 } as const;
          // Retry backoff and the following long poll can take up to 125 seconds.
          const state = !clock
            ? "stopped"
            : clock.failedAt !== undefined && now - clock.failedAt <= 150000
              ? "network"
              : clock.success === null
                ? "starting"
                : "polling";
          const ageSeconds = Math.max(
            0,
            Math.floor((now - (clock?.success ?? clock?.started ?? now)) / 1000),
          );
          return { botId, state, ageSeconds } as const;
        });
    },
    configureConnector: outward.configureConnector,
    async scheduleAlert(alert: ScheduleAlert, timeZone: string, teamAssistant: boolean) {
      const bot = store.bot(alert.botId);
      if (
        bot?.state !== "connected" ||
        !bot.owner ||
        !Number.isSafeInteger(bot.owner.tgId) ||
        bot.owner.tgId <= 0
      )
        return;
      const language = telegramLanguage(bot.owner.language);
      const words = scheduleAlertText[language];
      const date = new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-US", {
        timeZone,
        day: "numeric",
        month: "long",
      });
      const time = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
      const when = (at: number) => `${date.format(at)}, ${time.format(at)}`;
      const name =
        teamAssistant && alert.name === scheduleAlertText.en.daily ? words.daily : alert.name;
      const [title, detail] = words[alert.outcome](name, when(alert.scheduledFor));
      await apiOf(bot).call("sendMessage", {
        chat_id: bot.owner.tgId,
        parse_mode: "HTML",
        link_preview_options: { is_disabled: true },
        text: [
          `<b>${escapeTelegramHtml(title)}</b>`,
          detail,
          ...(alert.nextRunAt === null ? [] : [words.next(when(alert.nextRunAt))]),
        ].join("\n"),
      });
    },
    provision: (botId: string, content: string) => {
      requireStart(botId);
      return connect(botId, content, null);
    },
    enrolledOwner(botId: string) {
      const bot = connectedBot(botId);
      return bot.state === "connected" && bot.owner
        ? {
            user: bot.owner.tgId,
            name: bot.owner.name,
            language: telegramLanguage(bot.owner.language),
          }
        : null;
    },
    enrollmentCode: (botId: string) => {
      const bot = connectedBot(botId);
      if (bot.phoneHash === null || bot.state !== "waiting_for_pair")
        throw new BotsError("conflict", packageText.notWaiting);
      return codes.current(botId);
    },
    serve,
    onIdle,
    onFailed,
    onPending,
    onActive: settle,
    // The bot was deleted: its rows went with it.
    forgetBot: async (botId: string) => {
      await stopLoop(botId);
      clearPairing(botId);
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
          if (bot !== null)
            await closeMessage(bot, prompt, languageOfChat(bot, prompt.chatId).closed);
        }
      }),
  };
}
