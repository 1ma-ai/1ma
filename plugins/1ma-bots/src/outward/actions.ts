import { createHash, randomBytes } from "node:crypto";
import { outwardAgentText as text, outwardText, telegramLanguage } from "../../strings.js";
import { BotsError } from "../errors.js";
import { chatConversationOf } from "../chat/turns.js";
import { TelegramApiError, type TelegramApi, type TelegramCallbackQuery } from "../telegram/api.js";
import type { TelegramHost } from "../telegram/service.js";
import type { Conversation, Person, TelegramBot, TelegramStore } from "../telegram/store.js";
import { card, nameOf, type Snapshot, type Status } from "./card.js";
import {
  configuration,
  send,
  tools,
  type Configuration,
  type Action,
  type ProposalTool,
} from "./connectors.js";

const DAY = 86_400_000;
const digest = (value: string) => createHash("sha256").update(value).digest("base64url");
const nonce = () => randomBytes(16).toString("hex");
export const OUTWARD_PRESS = /^o([ad]):([\w-]{43})$/u;
export interface OutwardHost {
  timezone(botId: string, tool: ProposalTool): string | null;
  routine(threadId: string, botId: string): boolean;
  send?: (action: Action, config: Configuration) => Promise<void>;
}

interface Row {
  id: string;
  bot_id: string;
  thread_id: string;
  chat_id: number;
  message_id: number;
  snapshot: string;
  status: Status;
  decider_name: string | null;
}
type Request =
  | { kind: "email"; to: string; subject: string; body: string }
  | { kind: "webhook"; body: string };
const unavailable = () => new BotsError("forbidden", text.unavailable);

// Whether something the turn of `requester` makes may go to chat `chatId`:
// their own direct chat, or a group they and the bot are in; without a
// requester (a routine), only the owner's direct chat.
export const chatAllowed =
  (host: Pick<TelegramHost, "allGroupMembers">, store: TelegramStore) =>
  (bot: TelegramBot, chatId: number, requester: number | null) => {
    if (!bot.owner || bot.state !== "connected") return false;
    if (requester === null) return chatId === bot.owner.tgId;
    const known = requester === bot.owner.tgId || store.person(bot.botId, requester) !== null;
    if (chatId > 0) return chatId === requester && known;
    return (
      store.group(bot.botId, chatId) !== null &&
      (known || host.allGroupMembers?.(bot.botId) === true)
    );
  };

export function outwardActions(
  host: TelegramHost,
  store: TelegramStore,
  apiOf: (bot: TelegramBot) => TelegramApi,
  place: (bot: TelegramBot, conversation: Conversation) => object,
  noteSent: (bot: TelegramBot, conversation: Conversation, ids: number[]) => void,
) {
  const db = host.db;
  function configureConnector(botId: string, kind: Action["kind"], content: string) {
    const settings = configuration(kind, content);
    db.prepare(`INSERT INTO outward_connectors(bot_id,kind,settings,revision) VALUES(?,?,?,?)
      ON CONFLICT(bot_id,kind) DO UPDATE SET settings=excluded.settings,revision=excluded.revision`).run(
      botId,
      kind,
      JSON.stringify(settings),
      nonce(),
    );
  }
  function connector(botId: string, kind: Action["kind"]) {
    const row = db
      .prepare<[string, string], { settings: string; revision: string }>(
        "SELECT settings,revision FROM outward_connectors WHERE bot_id=? AND kind=?",
      )
      .get(botId, kind);
    if (!row) return null;
    return { config: JSON.parse(row.settings) as Configuration, revision: row.revision };
  }

  const allowed = chatAllowed(host, store);

  // A turn may consume several queued messages. Every one must have the same
  // Telegram conversation and sender. Neither comes from the tool's arguments.
  async function source(threadId: string, botId: string) {
    if (host.outward?.routine(threadId, botId)) return { conversation: null, requester: null };
    const requests = await host.turnRequests(threadId, { ended: false });
    const people = new Map<number, Person>();
    const key = chatConversationOf(requests, host.pluginId, (hash) => {
      const person = store.requesterOfInput(hash, botId);
      if (!person) return null;
      people.set(person.tgId, person);
      return store.conversationOfInput(hash, botId);
    });
    const conversation = key === null ? null : store.conversation(key);
    if (people.size !== 1 || conversation?.botId !== botId || conversation.threadId !== threadId)
      throw unavailable();
    return { conversation, requester: [...people.values()][0]! };
  }

  async function propose(threadId: string, request: Request) {
    const botId = host.requireBot(threadId);
    const { conversation, requester } = await source(threadId, botId);
    const bot = store.bot(botId);
    const timezone = host.outward?.timezone(botId, tools[request.kind]);
    if (!timezone || !bot?.owner || host.botOfThread(threadId) !== botId) throw unavailable();
    const chatId = conversation?.chatId ?? bot.owner.tgId;
    if (!allowed(bot, chatId, requester?.tgId ?? null)) throw unavailable();
    const connection = connector(botId, request.kind);
    if (!connection) throw unavailable();
    const { config, revision } = connection;
    let action: Action;
    if (config.kind === "email" && request.kind === "email")
      action = { ...request, from: config.from };
    else if (config.kind === "webhook" && request.kind === "webhook")
      action = { ...request, url: config.url };
    else throw unavailable();
    const snapshot: Snapshot = {
      nonce: nonce(),
      botId,
      threadId,
      chatId,
      action,
      revision,
      timezone,
      requester: requester && { id: requester.tgId, name: nameOf(requester) },
      language: telegramLanguage(requester?.language ?? bot.owner.language),
      expires: host.now() + DAY,
    };
    const encoded = JSON.stringify(snapshot);
    const id = digest(encoded);
    const words = outwardText[snapshot.language];
    db.prepare(
      "INSERT INTO outward_cards(id,bot_id,chat_id,thread_id,snapshot,expires_at) VALUES(?,?,?,?,?,?)",
    ).run(id, botId, chatId, threadId, encoded, snapshot.expires);
    try {
      const sent = await apiOf(bot).call<{ message_id: number }>("sendMessage", {
        ...card(snapshot, "pending"),
        ...(conversation && place(bot, conversation)),
        reply_markup: {
          inline_keyboard: [
            [
              { text: words.confirm, callback_data: `oa:${id}` },
              { text: words.decline, callback_data: `od:${id}` },
            ],
          ],
        },
      });
      if (
        !Number.isSafeInteger(sent.message_id) ||
        !db.prepare("UPDATE outward_cards SET message_id=? WHERE id=?").run(sent.message_id, id)
          .changes
      )
        throw unavailable();
      if (conversation) noteSent(bot, conversation, [sent.message_id]);
    } catch {
      db.prepare("DELETE FROM outward_cards WHERE id=? AND message_id IS NULL").run(id);
      throw unavailable();
    }
    return JSON.stringify({ pending: true });
  }

  // Claim before I/O. If the process dies after this transaction commits, the
  // next poll only refreshes the card. Delivery is uncertain until acknowledged.
  const claim = db.transaction(
    (botId: string, id: string, query: TelegramCallbackQuery, person: Person, approve: boolean) => {
      const row = db
        .prepare<[string, string], Row>(
          "SELECT * FROM outward_cards WHERE id=? AND bot_id=? AND status='pending'",
        )
        .get(id, botId);
      const bot = store.bot(botId);
      if (
        !row ||
        !bot?.owner ||
        !query.message ||
        query.from.is_bot ||
        query.message.chat.id !== row.chat_id ||
        (row.chat_id > 0 && query.message.chat.type !== "private") ||
        query.message.message_id !== row.message_id ||
        digest(row.snapshot) !== id
      )
        return null;
      const value = JSON.parse(row.snapshot) as Snapshot;
      if (
        value.botId !== botId ||
        value.chatId !== row.chat_id ||
        value.threadId !== row.thread_id ||
        (person.tgId !== value.requester?.id && person.tgId !== bot.owner.tgId)
      )
        return null;
      const { action } = value;
      const current = connector(botId, action.kind);
      const at = host.now();
      const valid =
        allowed(bot, row.chat_id, value.requester?.id ?? null) &&
        host.botOfThread(row.thread_id) === botId &&
        host.outward?.timezone(botId, tools[action.kind]) === value.timezone &&
        current?.revision === value.revision &&
        (action.kind === "webhook"
          ? current.config.kind === "webhook" && current.config.url === action.url
          : current.config.kind === "email" && current.config.from === action.from);
      const status: Status =
        at >= value.expires ? "expired" : !valid ? "changed" : approve ? "uncertain" : "declined";
      const decided = status === "uncertain" || status === "declined";
      const result = db
        .prepare(`UPDATE outward_cards SET status=?,dirty=1,decided_at=?,decider_id=?,decider_name=?,decision_digest=?
      WHERE id=? AND status='pending'`)
        .run(
          status,
          decided ? at : null,
          decided ? person.tgId : null,
          decided ? nameOf(person) : null,
          decided ? digest(JSON.stringify([id, person.tgId, approve, at])) : null,
          id,
        );
      return result.changes === 1 && status === "uncertain" && current
        ? { action, config: current.config }
        : null;
    },
  );
  async function press(
    bot: TelegramBot,
    query: TelegramCallbackQuery,
    person: Person,
    approve: boolean,
    id: string,
  ) {
    const job = claim.immediate(bot.botId, id, query, person, approve);
    if (job) {
      try {
        await (host.outward?.send ?? send)(job.action, job.config);
        db.prepare("UPDATE outward_cards SET status='sent',dirty=1 WHERE id=?").run(id);
      } catch {
        // Never log a transport failure: SMTP errors can include credentials.
      }
    }
    await refresh(bot, id);
  }

  async function refresh(bot: TelegramBot, id?: string) {
    const now = host.now();
    if (!id) {
      db.prepare(
        "UPDATE outward_cards SET status='expired',dirty=1 WHERE bot_id=? AND status='pending' AND expires_at<=?",
      ).run(bot.botId, now);
      db.prepare("DELETE FROM outward_cards WHERE bot_id=? AND expires_at<?").run(
        bot.botId,
        now - 30 * DAY,
      );
    }
    const rows = db
      .prepare<[string, string | null, string | null], Row>(
        "SELECT * FROM outward_cards WHERE bot_id=? AND dirty=1 AND message_id IS NOT NULL AND (? IS NULL OR id=?) LIMIT 10",
      )
      .all(bot.botId, id ?? null, id ?? null);
    for (const row of rows) {
      if (store.bot(bot.botId)?.token !== bot.token) return;
      if (digest(row.snapshot) !== row.id) {
        db.prepare("UPDATE outward_cards SET dirty=0 WHERE id=?").run(row.id);
        continue;
      }
      try {
        await apiOf(bot).call("editMessageText", {
          ...card(JSON.parse(row.snapshot) as Snapshot, row.status, row.decider_name ?? ""),
          message_id: row.message_id,
          reply_markup: { inline_keyboard: [] },
        });
      } catch (error) {
        // A deleted or already edited message must not block later cards.
        if (!(error instanceof TelegramApiError) || ![400, 403].includes(error.status ?? 0))
          continue;
      }
      db.prepare("UPDATE outward_cards SET dirty=0 WHERE id=? AND status=?").run(
        row.id,
        row.status,
      );
    }
  }
  return { configureConnector, propose, press, refresh };
}
