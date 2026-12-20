import type Database from "better-sqlite3";
import { keepChatInput } from "../chat/ledger.js";
import type { PromptChoice } from "./prompts.js";

// One bot per bot. The token is kept here for the plugin alone: tasks and
// agents never get it.
export const TELEGRAM_TABLES = `
  CREATE TABLE telegram_bots (
    bot_id TEXT PRIMARY KEY,
    tg_bot_id INTEGER NOT NULL UNIQUE,
    username TEXT NOT NULL,
    token TEXT NOT NULL,
    state TEXT NOT NULL,
    owner_tg_id INTEGER,
    owner_name TEXT,
    owner_language TEXT,
    update_offset INTEGER NOT NULL DEFAULT 0,
    connected_at INTEGER NOT NULL
  );
  CREATE TABLE telegram_conversations (
    key TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    thread_id TEXT NOT NULL,
    last_message_at INTEGER NOT NULL
  );
  CREATE INDEX telegram_conversations_thread ON telegram_conversations (thread_id);
  CREATE INDEX telegram_conversations_bot ON telegram_conversations (bot_id);
  CREATE TABLE telegram_inputs (
    bot_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_id, hash)
  );
  CREATE INDEX telegram_inputs_created ON telegram_inputs (created_at);
  CREATE TABLE telegram_seen (
    bot_id TEXT NOT NULL,
    update_id INTEGER NOT NULL,
    PRIMARY KEY (bot_id, update_id)
  );
`;

// A request a task waits on, sent to Telegram: its buttons answer it, or it
// points to 1ma, until it is closed.
export const TELEGRAM_PROMPT_TABLE = `
  CREATE TABLE telegram_prompts (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    interaction_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    message_id INTEGER,
    html TEXT NOT NULL,
    choices TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (thread_id, interaction_id)
  );
  CREATE INDEX telegram_prompts_bot ON telegram_prompts (bot_id);
`;

// People the owner let write to the bot (step 3). Only the owner adds them,
// from Telegram's own contact picker.
export const TELEGRAM_PEOPLE_TABLE = `
  CREATE TABLE telegram_people (
    bot_id TEXT NOT NULL,
    tg_user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    username TEXT,
    language TEXT NOT NULL DEFAULT '',
    added_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, tg_user_id)
  );
`;

// What the hourly limits count (a person's turns, notices, sends to the
// owner), kept across restarts; rows older than an hour go.
export const TELEGRAM_MARKS_TABLE = `
  CREATE TABLE telegram_marks (
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX telegram_marks_key ON telegram_marks (bot_id, key, at);
`;

// Groups the owner added the bot to (step 4), and which conversation each
// message there belongs to, so a reply finds its task also after a restart.
export const TELEGRAM_GROUP_TABLES = `
  CREATE TABLE telegram_groups (
    bot_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, chat_id)
  );
  CREATE TABLE telegram_messages (
    bot_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    message_id INTEGER NOT NULL,
    conversation_key TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, chat_id, message_id)
  );
  CREATE INDEX telegram_messages_at ON telegram_messages (bot_id, at);
  ALTER TABLE telegram_conversations ADD COLUMN reply_to INTEGER;
`;

// A stranger's request to talk to the bot, which the owner allows or declines
// in Telegram. Its owner message is known once Telegram took it.
export const TELEGRAM_ACCESS_TABLE = `
  CREATE TABLE telegram_access_requests (
    bot_id TEXT NOT NULL,
    tg_user_id INTEGER NOT NULL,
    id TEXT NOT NULL UNIQUE,
    owner_tg_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    username TEXT,
    language TEXT NOT NULL DEFAULT '',
    owner_message_id INTEGER,
    owner_html TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    PRIMARY KEY (bot_id, tg_user_id)
  );
`;

export const TELEGRAM_BOT_TABLES = [
  "telegram_bots",
  "telegram_conversations",
  "telegram_inputs",
  "telegram_seen",
  "telegram_prompts",
  "telegram_people",
  "telegram_marks",
  "telegram_groups",
  "telegram_messages",
  "telegram_access_requests",
] as const;

// A request stays open this long, and a decline holds this long after it.
export const ACCESS_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

// What reached Telegram's queue before a bot was connected, or while it was
// paused, is not answered: a stale task is worse than none.
export const SEEN_KEPT = 1_000;
export const INPUTS_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export type BotState = "waiting_for_pair" | "connected" | "token_revoked" | "token_in_use";
export const POLLED_STATES: readonly BotState[] = ["waiting_for_pair", "connected"];

export interface TelegramBot {
  botId: string;
  tgBotId: number;
  username: string;
  token: string;
  state: BotState;
  owner: { tgId: number; name: string; language: string } | null;
  offset: number;
  connectedAt: number;
  phoneHash: string | null;
}

interface BotRow {
  bot_id: string;
  tg_bot_id: number;
  username: string;
  token: string;
  state: BotState;
  owner_tg_id: number | null;
  owner_name: string | null;
  owner_language: string | null;
  update_offset: number;
  connected_at: number;
  phone_hash: string | null;
}

const botOf = (row: BotRow | undefined): TelegramBot | null =>
  row === undefined
    ? null
    : {
        botId: row.bot_id,
        tgBotId: row.tg_bot_id,
        username: row.username,
        token: row.token,
        state: row.state,
        owner:
          row.owner_tg_id === null
            ? null
            : {
                tgId: row.owner_tg_id,
                name: row.owner_name ?? "",
                language: row.owner_language ?? "",
              },
        offset: row.update_offset,
        connectedAt: row.connected_at,
        phoneHash: row.phone_hash,
      };

export interface Conversation {
  key: string;
  botId: string;
  chatId: number;
  threadId: string;
  // In a group: the last message the task was given, which its answer replies to.
  replyTo?: number | null;
}

export interface SentPrompt {
  id: string;
  botId: string;
  threadId: string;
  interactionId: string;
  chatId: number;
  messageId: number | null;
  html: string;
  choices: PromptChoice[];
  closed: boolean;
}

interface PromptRow {
  id: string;
  bot_id: string;
  thread_id: string;
  interaction_id: string;
  chat_id: number;
  message_id: number | null;
  html: string;
  choices: string;
  closed: number;
}

const promptOfRow = (row: PromptRow): SentPrompt => ({
  id: row.id,
  botId: row.bot_id,
  threadId: row.thread_id,
  interactionId: row.interaction_id,
  chatId: row.chat_id,
  messageId: row.message_id,
  html: row.html,
  choices: JSON.parse(row.choices) as PromptChoice[],
  closed: row.closed === 1,
});

export interface Person {
  tgId: number;
  name: string;
  username: string | null;
  language: string;
}

interface PersonRow {
  tg_user_id: number;
  name: string;
  username: string | null;
  language: string;
}

const personOf = (row: PersonRow): Person => ({
  tgId: row.tg_user_id,
  name: row.name,
  username: row.username,
  language: row.language,
});

export interface AccessRequest {
  id: string;
  botId: string;
  tgUserId: number;
  ownerTgId: number;
  name: string;
  username: string | null;
  language: string;
  ownerMessageId: number | null;
  ownerHtml: string | null;
  state: "open" | "declined";
  createdAt: number;
  decidedAt: number | null;
}

interface AccessRow {
  id: string;
  bot_id: string;
  tg_user_id: number;
  owner_tg_id: number;
  name: string;
  username: string | null;
  language: string;
  owner_message_id: number | null;
  owner_html: string | null;
  state: "open" | "declined";
  created_at: number;
  decided_at: number | null;
}

const accessOf = (row: AccessRow | undefined): AccessRequest | null =>
  row === undefined
    ? null
    : {
        id: row.id,
        botId: row.bot_id,
        tgUserId: row.tg_user_id,
        ownerTgId: row.owner_tg_id,
        name: row.name,
        username: row.username,
        language: row.language,
        ownerMessageId: row.owner_message_id,
        ownerHtml: row.owner_html,
        state: row.state,
        createdAt: row.created_at,
        decidedAt: row.decided_at,
      };

// What a person's earlier request means for a new one: a fresh decline holds
// it off, an open one is the request (still to reach the owner, or waiting on
// them), and anything older is replaced.
export const accessHold = (
  request: AccessRequest | null,
  now: number,
): "declined" | "delivered" | "undelivered" | null => {
  if (request === null) return null;
  if (request.state === "declined")
    return request.decidedAt !== null && request.decidedAt > now - ACCESS_KEPT_MS
      ? "declined"
      : null;
  if (request.createdAt <= now - ACCESS_KEPT_MS) return null;
  return request.ownerMessageId === null ? "undelivered" : "delivered";
};

export const dmKey = (botId: string, chatId: number) => `${botId}:${chatId}:dm`;
export const topicKey = (botId: string, chatId: number, topicId: number) =>
  `${botId}:${chatId}:topic:${topicId}`;
// A forum's General topic: its messages carry no topic id.
export const generalKey = (botId: string, chatId: number) => `${botId}:${chatId}:topic:general`;
export const chainKey = (botId: string, chatId: number, rootId: number) =>
  `${botId}:${chatId}:chain:${rootId}`;
// A group's messages are kept this long to find a reply's conversation.
export const MESSAGES_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

export class TelegramStore {
  constructor(private readonly db: Database.Database) {}

  staffHeld(): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM company_staff_hold").get());
  }

  bot(botId: string): TelegramBot | null {
    return botOf(
      this.db.prepare<[string], BotRow>("SELECT * FROM telegram_bots WHERE bot_id = ?").get(botId),
    );
  }

  botByTelegramId(tgBotId: number): TelegramBot | null {
    return botOf(
      this.db
        .prepare<[number], BotRow>("SELECT * FROM telegram_bots WHERE tg_bot_id = ?")
        .get(tgBotId),
    );
  }

  polled(): TelegramBot[] {
    return this.db
      .prepare<[], BotRow>(
        `SELECT * FROM telegram_bots WHERE state IN (${POLLED_STATES.map((state) => `'${state}'`).join(", ")})`,
      )
      .all()
      .map((row) => botOf(row)!);
  }

  // A new token for the bot: whatever its earlier bot knew goes.
  connect(args: {
    botId: string;
    tgBotId: number;
    username: string;
    token: string;
    phoneHash?: string | null;
    offset: number;
    at: number;
  }): void {
    this.db.transaction(() => {
      this.forget(args.botId);
      this.db
        .prepare(
          `INSERT INTO telegram_bots (bot_id, tg_bot_id, username, token, state, update_offset, connected_at, phone_hash)
           VALUES (?, ?, ?, ?, 'waiting_for_pair', ?, ?, ?)`,
        )
        .run(
          args.botId,
          args.tgBotId,
          args.username,
          args.token,
          args.offset,
          args.at,
          args.phoneHash ?? null,
        );
    })();
  }

  forget(botId: string): void {
    for (const table of TELEGRAM_BOT_TABLES)
      this.db.prepare(`DELETE FROM ${table} WHERE bot_id = ?`).run(botId);
  }

  // Only while the bot still has this token: a new connection keeps its own state.
  setState(botId: string, token: string, state: BotState): boolean {
    return (
      this.db
        .prepare("UPDATE telegram_bots SET state = ? WHERE bot_id = ? AND token = ?")
        .run(state, botId, token).changes === 1
    );
  }

  reenroll(botId: string, token: string, hash: string, at: number): void {
    this.db.transaction(() => {
      const updated = this.db
        .prepare(
          `UPDATE telegram_bots SET state='waiting_for_pair', phone_hash=?, owner_tg_id=NULL,
        owner_name=NULL,owner_language=NULL,connected_at=max(connected_at+1,?)
        WHERE bot_id=? AND token=? AND state IN ('connected','waiting_for_pair')`,
        )
        .run(hash, at, botId, token);
      if (!updated.changes) throw Error("Telegram connection changed");
      this.db
        .prepare("UPDATE telegram_prompts SET closed=1 WHERE bot_id=? AND closed=0")
        .run(botId);
      this.db
        .prepare(
          "UPDATE outward_cards SET status='changed',dirty=1 WHERE bot_id=? AND status='pending'",
        )
        .run(botId);
      this.db
        .prepare(
          "UPDATE telegram_access_requests SET state='declined', decided_at=? WHERE bot_id=? AND state='open'",
        )
        .run(at - ACCESS_KEPT_MS, botId);
    })();
  }

  // Only the first claim counts.
  claim(
    botId: string,
    owner: { tgId: number; name: string; language: string },
    phoneHash: string | null = null,
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE telegram_bots SET owner_tg_id = ?, owner_name = ?, owner_language = ?, state = 'connected', phone_hash=NULL
           WHERE bot_id = ? AND owner_tg_id IS NULL AND state = 'waiting_for_pair' AND phone_hash IS ?`,
        )
        .run(owner.tgId, owner.name, owner.language, botId, phoneHash).changes === 1
    );
  }

  noteOwner(botId: string, name: string, language: string): void {
    this.db
      .prepare("UPDATE telegram_bots SET owner_name = ?, owner_language = ? WHERE bot_id = ?")
      .run(name, language, botId);
  }

  // Only while the bot is still paired with the owner who picked them: a bot
  // forgotten meanwhile keeps no one. Added again: the name the owner picked
  // now, the language they wrote in kept.
  // Their request, open or declined, ends with it.
  addPerson(
    botId: string,
    ownerTgId: number,
    person: Omit<Person, "language"> & { language?: string },
    at: number,
  ): boolean {
    return this.db.transaction(() => {
      const added =
        this.db
          .prepare(
            `INSERT INTO telegram_people (bot_id, tg_user_id, name, username, language, added_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (
               SELECT 1 FROM telegram_bots WHERE bot_id = ? AND owner_tg_id = ?
             )
             ON CONFLICT (bot_id, tg_user_id) DO UPDATE SET name = excluded.name, username = excluded.username`,
          )
          .run(
            botId,
            person.tgId,
            person.name,
            person.username,
            person.language ?? "",
            at,
            botId,
            ownerTgId,
          ).changes === 1;
      if (added) this.dropAccess(botId, person.tgId);
      return added;
    })();
  }

  accessRequest(botId: string, tgUserId: number): AccessRequest | null {
    return accessOf(
      this.db
        .prepare<[string, number], AccessRow>(
          "SELECT * FROM telegram_access_requests WHERE bot_id = ? AND tg_user_id = ?",
        )
        .get(botId, tgUserId),
    );
  }

  // A new request, only while the bot is paired with this owner, the person is
  // not let write, and their earlier request may be replaced (see accessHold):
  // two presses at once make one request, and no old button gets around a decline.
  requestAccess(args: {
    id: string;
    botId: string;
    ownerTgId: number;
    person: Person;
    at: number;
  }): boolean {
    const { id, botId, ownerTgId, person, at } = args;
    const before = at - ACCESS_KEPT_MS;
    return (
      this.db
        .prepare(
          `INSERT INTO telegram_access_requests
             (bot_id, tg_user_id, id, owner_tg_id, name, username, language, state, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, 'open', ?
           WHERE EXISTS (SELECT 1 FROM telegram_bots WHERE bot_id = ? AND owner_tg_id = ?)
             AND NOT EXISTS (SELECT 1 FROM telegram_people WHERE bot_id = ? AND tg_user_id = ?)
           ON CONFLICT (bot_id, tg_user_id) DO UPDATE SET
             id = excluded.id, owner_tg_id = excluded.owner_tg_id, name = excluded.name,
             username = excluded.username, language = excluded.language, owner_message_id = NULL,
             owner_html = NULL, state = 'open', created_at = excluded.created_at, decided_at = NULL
           WHERE (state = 'open' AND created_at <= ?) OR (state = 'declined' AND decided_at <= ?)`,
        )
        .run(
          botId,
          person.tgId,
          id,
          ownerTgId,
          person.name,
          person.username,
          person.language,
          at,
          botId,
          ownerTgId,
          botId,
          person.tgId,
          before,
          before,
        ).changes === 1
    );
  }

  // The owner's message went: from now on only it answers the request.
  deliveredAccess(id: string, messageId: number, html: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE telegram_access_requests SET owner_message_id = ?, owner_html = ?
           WHERE id = ? AND state = 'open' AND owner_message_id IS NULL`,
        )
        .run(messageId, html, id).changes === 1
    );
  }

  // Allowed from the owner message of an open request made under this owner:
  // the person is added as /add adds them, which ends the request.
  grantAccess(
    botId: string,
    id: string,
    ownerTgId: number,
    messageId: number,
    at: number,
  ): AccessRequest | null {
    return this.db.transaction(() => {
      const request = accessOf(
        this.db
          .prepare<[string, string, number, number, number], AccessRow>(
            `SELECT * FROM telegram_access_requests WHERE bot_id = ? AND id = ? AND state = 'open'
             AND owner_tg_id = ? AND owner_message_id = ? AND created_at > ?`,
          )
          .get(botId, id, ownerTgId, messageId, at - ACCESS_KEPT_MS),
      );
      if (request === null) return null;
      const added = this.addPerson(
        request.botId,
        ownerTgId,
        {
          tgId: request.tgUserId,
          name: request.name,
          username: request.username,
          language: request.language,
        },
        at,
      );
      return added ? request : null;
    })();
  }

  declineAccess(
    botId: string,
    id: string,
    ownerTgId: number,
    messageId: number,
    at: number,
  ): AccessRequest | null {
    return accessOf(
      this.db
        .prepare<[number, string, string, number, number, number], AccessRow>(
          `UPDATE telegram_access_requests SET state = 'declined', decided_at = ?
           WHERE bot_id = ? AND id = ? AND state = 'open' AND owner_tg_id = ?
           AND owner_message_id = ? AND created_at > ? RETURNING *`,
        )
        .get(at, botId, id, ownerTgId, messageId, at - ACCESS_KEPT_MS),
    );
  }

  // A request the owner could not be shown who made it goes; the person may ask again.
  dropUnsent(botId: string, tgUserId: number): void {
    this.db
      .prepare(
        `DELETE FROM telegram_access_requests
         WHERE bot_id = ? AND tg_user_id = ? AND owner_message_id IS NULL`,
      )
      .run(botId, tgUserId);
  }

  private dropAccess(botId: string, tgUserId: number): void {
    this.db
      .prepare("DELETE FROM telegram_access_requests WHERE bot_id = ? AND tg_user_id = ?")
      .run(botId, tgUserId);
  }

  person(botId: string, tgId: number): Person | null {
    const row = this.db
      .prepare<[string, number], PersonRow>(
        "SELECT tg_user_id, name, username, language FROM telegram_people WHERE bot_id = ? AND tg_user_id = ?",
      )
      .get(botId, tgId);
    return row === undefined ? null : personOf(row);
  }

  people(botId: string): Person[] {
    return this.db
      .prepare<[string], PersonRow>(
        "SELECT tg_user_id, name, username, language FROM telegram_people WHERE bot_id = ? ORDER BY added_at, tg_user_id",
      )
      .all(botId)
      .map(personOf);
  }

  notePerson(botId: string, person: Person): void {
    this.db
      .prepare(
        "UPDATE telegram_people SET name = ?, username = ?, language = ? WHERE bot_id = ? AND tg_user_id = ?",
      )
      .run(person.name, person.username, person.language, botId, person.tgId);
  }

  // The person, the task their chat went to and the questions asked there:
  // nothing of theirs reaches the bot's tasks any more, also once they are
  // added again. The questions still open come back, to take their buttons off.
  removePerson(botId: string, tgId: number): { person: Person; prompts: SentPrompt[] } | null {
    return this.db.transaction(() => {
      const row = this.db
        .prepare<[string, number], PersonRow>(
          "DELETE FROM telegram_people WHERE bot_id = ? AND tg_user_id = ? RETURNING tg_user_id, name, username, language",
        )
        .get(botId, tgId);
      if (row === undefined) return null;
      this.dropAccess(botId, tgId);
      this.unlink(dmKey(botId, tgId));
      this.db
        .prepare(
          "DELETE FROM outward_cards WHERE bot_id = ? AND chat_id = ? AND status = 'pending'",
        )
        .run(botId, tgId);
      const prompts = this.db
        .prepare<[string, number], PromptRow>(
          "DELETE FROM telegram_prompts WHERE bot_id = ? AND chat_id = ? RETURNING *",
        )
        .all(botId, tgId)
        .filter((prompt) => prompt.closed === 0)
        .map(promptOfRow);
      return { person: personOf(row), prompts };
    })();
  }

  marks(botId: string, key: string, since: number): number {
    return this.db
      .prepare<[string, string, number], { n: number }>(
        "SELECT count(*) AS n FROM telegram_marks WHERE bot_id = ? AND key = ? AND at > ?",
      )
      .get(botId, key, since)!.n;
  }

  // Marks at or before `forgottenBefore` are no longer counted by anyone.
  mark(botId: string, key: string, at: number, forgottenBefore: number): void {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM telegram_marks WHERE bot_id = ? AND at <= ?")
        .run(botId, forgottenBefore);
      this.db
        .prepare("INSERT INTO telegram_marks (bot_id, key, at) VALUES (?, ?, ?)")
        .run(botId, key, at);
    })();
  }

  seen(botId: string, updateId: number): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM telegram_seen WHERE bot_id = ? AND update_id = ?")
        .get(botId, updateId) !== undefined
    );
  }

  // The update is done: never handled again, and polling goes on after it.
  handled(botId: string, updateId: number): void {
    this.db.transaction(() => {
      this.db
        .prepare("INSERT OR IGNORE INTO telegram_seen (bot_id, update_id) VALUES (?, ?)")
        .run(botId, updateId);
      this.db
        .prepare("UPDATE telegram_bots SET update_offset = MAX(update_offset, ?) WHERE bot_id = ?")
        .run(updateId + 1, botId);
      this.db
        .prepare(
          `DELETE FROM telegram_seen WHERE bot_id = ? AND update_id NOT IN (
             SELECT update_id FROM telegram_seen WHERE bot_id = ? ORDER BY update_id DESC LIMIT ?
           )`,
        )
        .run(botId, botId, SEEN_KEPT);
    })();
  }

  conversation(key: string): Conversation | null {
    const row = this.db
      .prepare<
        [string],
        { key: string; bot_id: string; chat_id: number; thread_id: string; reply_to: number | null }
      >(
        "SELECT key, bot_id, chat_id, thread_id, reply_to FROM telegram_conversations WHERE key = ?",
      )
      .get(key);
    return row === undefined
      ? null
      : {
          key: row.key,
          botId: row.bot_id,
          chatId: row.chat_id,
          threadId: row.thread_id,
          replyTo: row.reply_to,
        };
  }

  // The message a group conversation's next answer replies to.
  replyTo(key: string, messageId: number): void {
    this.db
      .prepare("UPDATE telegram_conversations SET reply_to = ? WHERE key = ?")
      .run(messageId, key);
  }

  // Only while the bot is still paired with the owner who added it.
  admitGroup(botId: string, ownerTgId: number, chatId: number, title: string, at: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT INTO telegram_groups (bot_id, chat_id, title, added_at)
           SELECT ?, ?, ?, ? WHERE EXISTS (
             SELECT 1 FROM telegram_bots WHERE bot_id = ? AND owner_tg_id = ?
           )
           ON CONFLICT (bot_id, chat_id) DO UPDATE SET title = excluded.title`,
        )
        .run(botId, chatId, title, at, botId, ownerTgId).changes === 1
    );
  }

  group(botId: string, chatId: number): { title: string } | null {
    return (
      this.db
        .prepare<[string, number], { title: string }>(
          "SELECT title FROM telegram_groups WHERE bot_id = ? AND chat_id = ?",
        )
        .get(botId, chatId) ?? null
    );
  }

  noteGroup(botId: string, chatId: number, title: string): void {
    this.db
      .prepare("UPDATE telegram_groups SET title = ? WHERE bot_id = ? AND chat_id = ?")
      .run(title, botId, chatId);
  }

  // A basic group that became a supergroup has a new id; the owner's
  // admission goes with it. Its old chat takes no more messages, so what was
  // kept of it goes as on leaving, and its open questions come back.
  moveGroup(botId: string, from: number, to: number): SentPrompt[] {
    return this.db.transaction(() => {
      this.db
        .prepare(
          "UPDATE OR IGNORE telegram_groups SET chat_id = ? WHERE bot_id = ? AND chat_id = ?",
        )
        .run(to, botId, from);
      return this.leaveGroup(botId, from);
    })();
  }

  // The bot left the group or was removed: nothing of it stays, and the
  // questions still open there come back to take their buttons off.
  leaveGroup(botId: string, chatId: number): SentPrompt[] {
    return this.db.transaction(() => {
      for (const table of [
        "telegram_groups",
        "telegram_messages",
        "telegram_conversations",
        "outward_cards",
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE bot_id = ? AND chat_id = ?`).run(botId, chatId);
      const prefix = `${botId}:${chatId}:`;
      this.db
        .prepare(
          "DELETE FROM telegram_inputs WHERE bot_id = ? AND substr(conversation_key, 1, length(?)) = ?",
        )
        .run(botId, prefix, prefix);
      return this.db
        .prepare<[string, number], PromptRow>(
          "DELETE FROM telegram_prompts WHERE bot_id = ? AND chat_id = ? RETURNING *",
        )
        .all(botId, chatId)
        .filter((prompt) => prompt.closed === 0)
        .map(promptOfRow);
    })();
  }

  noteMessage(botId: string, chatId: number, messageId: number, key: string, at: number): void {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM telegram_messages WHERE bot_id = ? AND at <= ?")
        .run(botId, at - MESSAGES_KEPT_MS);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO telegram_messages (bot_id, chat_id, message_id, conversation_key, at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(botId, chatId, messageId, key, at);
    })();
  }

  conversationOfMessage(
    botId: string,
    chatId: number,
    messageId: number,
    now: number,
  ): string | null {
    return (
      this.db
        .prepare<[string, number, number, number], { conversation_key: string }>(
          `SELECT conversation_key FROM telegram_messages
           WHERE bot_id = ? AND chat_id = ? AND message_id = ? AND at > ?`,
        )
        .get(botId, chatId, messageId, now - MESSAGES_KEPT_MS)?.conversation_key ?? null
    );
  }

  conversationOfThread(threadId: string, botId: string): Conversation | null {
    const row = this.db
      .prepare<[string, string], { key: string; chat_id: number }>(
        `SELECT key, chat_id FROM telegram_conversations WHERE thread_id = ? AND bot_id = ?
         ORDER BY last_message_at DESC LIMIT 1`,
      )
      .get(threadId, botId);
    return row === undefined ? null : { key: row.key, botId, chatId: row.chat_id, threadId };
  }

  link(conversation: Conversation, at: number): void {
    this.db
      .prepare(
        `INSERT INTO telegram_conversations (key, bot_id, chat_id, thread_id, last_message_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET thread_id = excluded.thread_id, last_message_at = excluded.last_message_at`,
      )
      .run(conversation.key, conversation.botId, conversation.chatId, conversation.threadId, at);
  }

  // Only while the conversation still goes to that task: an unlink meanwhile stays.
  touch(key: string, threadId: string, at: number): void {
    this.db
      .prepare(
        "UPDATE telegram_conversations SET last_message_at = ? WHERE key = ? AND thread_id = ?",
      )
      .run(at, key, threadId);
  }

  unlink(key: string): void {
    this.db.prepare("DELETE FROM telegram_conversations WHERE key = ?").run(key);
  }

  // The requests still open, whose buttons are to be taken off.
  unlinkThread(threadId: string): SentPrompt[] {
    this.db.prepare("DELETE FROM telegram_conversations WHERE thread_id = ?").run(threadId);
    return this.db
      .prepare<[string], PromptRow>("DELETE FROM telegram_prompts WHERE thread_id = ? RETURNING *")
      .all(threadId)
      .filter((row) => row.closed === 0)
      .map(promptOfRow);
  }

  // Only the first time a request is seen: false when it already went.
  addPrompt(prompt: Omit<SentPrompt, "messageId" | "closed">, at: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO telegram_prompts
             (id, bot_id, thread_id, interaction_id, chat_id, html, choices, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          prompt.id,
          prompt.botId,
          prompt.threadId,
          prompt.interactionId,
          prompt.chatId,
          prompt.html,
          JSON.stringify(prompt.choices),
          at,
        ).changes === 1
    );
  }

  setPromptMessage(id: string, messageId: number): void {
    this.db.prepare("UPDATE telegram_prompts SET message_id = ? WHERE id = ?").run(messageId, id);
  }

  removePrompt(id: string): void {
    this.db.prepare("DELETE FROM telegram_prompts WHERE id = ?").run(id);
  }

  prompt(id: string): SentPrompt | null {
    const row = this.db
      .prepare<[string], PromptRow>("SELECT * FROM telegram_prompts WHERE id = ?")
      .get(id);
    return row === undefined ? null : promptOfRow(row);
  }

  openPrompts(threadId: string): SentPrompt[] {
    return this.db
      .prepare<[string], PromptRow>(
        "SELECT * FROM telegram_prompts WHERE thread_id = ? AND closed = 0 ORDER BY created_at",
      )
      .all(threadId)
      .map(promptOfRow);
  }

  // Only one closing counts: a button press and the task's end may race.
  closePrompt(id: string): boolean {
    return (
      this.db.prepare("UPDATE telegram_prompts SET closed = 1 WHERE id = ? AND closed = 0").run(id)
        .changes === 1
    );
  }

  reopenPrompt(id: string): void {
    this.db.prepare("UPDATE telegram_prompts SET closed = 0 WHERE id = ?").run(id);
  }

  // Kept before the text goes to the task, so its answer is known even when the
  // turn ends at once; marked delivered once the task has it.
  noteInput(hash: string, botId: string, key: string, at: number, requester?: Person): void {
    this.db
      .prepare(
        `INSERT INTO telegram_inputs (bot_id, hash, conversation_key, created_at, requester) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (bot_id, hash) DO UPDATE SET conversation_key = excluded.conversation_key, requester = excluded.requester`,
      )
      .run(botId, hash, key, at, requester ? JSON.stringify(requester) : null);
    this.db.prepare("DELETE FROM telegram_inputs WHERE created_at < ?").run(at - INPUTS_KEPT_MS);
    keepChatInput(this.db, botId, hash, at);
  }

  delivered(hash: string, botId: string): void {
    this.db
      .prepare("UPDATE telegram_inputs SET delivered = 1 WHERE bot_id = ? AND hash = ?")
      .run(botId, hash);
  }

  wasDelivered(hash: string, botId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM telegram_inputs WHERE bot_id = ? AND hash = ? AND delivered = 1")
        .get(botId, hash) !== undefined
    );
  }

  requesterOfInput(hash: string, botId: string): Person | null {
    const row = this.db
      .prepare<[string, string], { requester: string | null }>(
        "SELECT requester FROM telegram_inputs WHERE hash = ? AND bot_id = ?",
      )
      .get(hash, botId);
    return row?.requester == null ? null : (JSON.parse(row.requester) as Person);
  }

  conversationOfInput(hash: string, botId: string): string | null {
    return (
      this.db
        .prepare<[string, string], { conversation_key: string }>(
          "SELECT conversation_key FROM telegram_inputs WHERE hash = ? AND bot_id = ?",
        )
        .get(hash, botId)?.conversation_key ?? null
    );
  }
}
