import type Database from "better-sqlite3";

// One bot per coworker. The token is kept here for the plugin alone: tasks and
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

export const TELEGRAM_BOT_TABLES = [
  "telegram_bots",
  "telegram_conversations",
  "telegram_inputs",
  "telegram_seen",
] as const;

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
      };

export interface Conversation {
  key: string;
  botId: string;
  chatId: number;
  threadId: string;
}

export const dmKey = (botId: string, chatId: number) => `${botId}:${chatId}:dm`;

export class TelegramStore {
  constructor(private readonly db: Database.Database) {}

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

  // A new token for the coworker: whatever its earlier bot knew goes.
  connect(args: {
    botId: string;
    tgBotId: number;
    username: string;
    token: string;
    offset: number;
    at: number;
  }): void {
    this.db.transaction(() => {
      this.forget(args.botId);
      this.db
        .prepare(
          `INSERT INTO telegram_bots (bot_id, tg_bot_id, username, token, state, update_offset, connected_at)
           VALUES (?, ?, ?, ?, 'waiting_for_pair', ?, ?)`,
        )
        .run(args.botId, args.tgBotId, args.username, args.token, args.offset, args.at);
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

  // Only the first claim counts.
  claim(botId: string, owner: { tgId: number; name: string; language: string }): boolean {
    return (
      this.db
        .prepare(
          `UPDATE telegram_bots SET owner_tg_id = ?, owner_name = ?, owner_language = ?, state = 'connected'
           WHERE bot_id = ? AND owner_tg_id IS NULL AND state = 'waiting_for_pair'`,
        )
        .run(owner.tgId, owner.name, owner.language, botId).changes === 1
    );
  }

  noteOwner(botId: string, name: string, language: string): void {
    this.db
      .prepare("UPDATE telegram_bots SET owner_name = ?, owner_language = ? WHERE bot_id = ?")
      .run(name, language, botId);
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
      .prepare<[string], { key: string; bot_id: string; chat_id: number; thread_id: string }>(
        "SELECT key, bot_id, chat_id, thread_id FROM telegram_conversations WHERE key = ?",
      )
      .get(key);
    return row === undefined
      ? null
      : { key: row.key, botId: row.bot_id, chatId: row.chat_id, threadId: row.thread_id };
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

  unlinkThread(threadId: string): void {
    this.db.prepare("DELETE FROM telegram_conversations WHERE thread_id = ?").run(threadId);
  }

  // Kept before the text goes to the task, so its answer is known even when the
  // turn ends at once; marked delivered once the task has it.
  noteInput(hash: string, botId: string, key: string, at: number): void {
    this.db
      .prepare(
        `INSERT INTO telegram_inputs (bot_id, hash, conversation_key, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (bot_id, hash) DO UPDATE SET conversation_key = excluded.conversation_key`,
      )
      .run(botId, hash, key, at);
    this.db.prepare("DELETE FROM telegram_inputs WHERE created_at < ?").run(at - INPUTS_KEPT_MS);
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
