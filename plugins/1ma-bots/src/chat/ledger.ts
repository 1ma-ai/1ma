import type Database from "better-sqlite3";
import { HOUR_MS } from "../limits.js";

// Kept apart from the Telegram and Slack tables, which a disconnect clears:
// a chat message stays a chat message, and a sent file stays counted, after
// the channel it came through is gone (step 2 of the chat plan). Messages
// already given to tasks before this table existed are copied in.
export const CHAT_LEDGER_TABLES = `CREATE TABLE chat_inputs (
    bot_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, hash)
  );
  CREATE INDEX chat_inputs_by_hash ON chat_inputs(hash);
  CREATE INDEX chat_inputs_by_time ON chat_inputs(at);
  CREATE TABLE file_sends (bot_id TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX file_sends_by_bot ON file_sends(bot_id, at);
  INSERT OR IGNORE INTO chat_inputs (bot_id, hash, at)
    SELECT bot_id, hash, created_at FROM telegram_inputs
    UNION ALL SELECT bot_id, hash, created_at FROM slack_inputs;`;

export const CHAT_LEDGER_BOT_TABLES = ["chat_inputs", "file_sends"] as const;

const INPUTS_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

// Called by each channel with the input it hands to a task.
// `ownWords`: it holds what its writer wrote and nothing they quoted from others.
export function keepChatInput(
  db: Database.Database,
  botId: string,
  hash: string,
  at: number,
  ownWords: boolean,
) {
  db.prepare(
    `INSERT INTO chat_inputs (bot_id, hash, at, own_words) VALUES (?, ?, ?, ?)
     ON CONFLICT (bot_id, hash) DO UPDATE SET at = excluded.at, own_words = excluded.own_words`,
  ).run(botId, hash, at, Number(ownWords));
  db.prepare("DELETE FROM chat_inputs WHERE at < ?").run(at - INPUTS_KEPT_MS);
}

export class ChatLedger {
  constructor(private readonly db: Database.Database) {}

  // Whether any of these inputs reached a task as a chat message, of any bot.
  anyChatInput(hashes: readonly string[]): boolean {
    const ask = this.db.prepare("SELECT 1 FROM chat_inputs WHERE hash = ? LIMIT 1");
    return hashes.some((hash) => ask.get(hash) !== undefined);
  }

  allOwnWords(botId: string, hashes: readonly string[]): boolean {
    const ask = this.db.prepare(
      "SELECT 1 FROM chat_inputs WHERE bot_id = ? AND hash = ? AND own_words = 1",
    );
    return hashes.length > 0 && hashes.every((hash) => ask.get(botId, hash) !== undefined);
  }

  filesThisHour(botId: string, now: number): number {
    return (
      this.db
        .prepare<[string, number], { n: number }>(
          "SELECT COUNT(*) AS n FROM file_sends WHERE bot_id = ? AND at > ?",
        )
        .get(botId, now - HOUR_MS)?.n ?? 0
    );
  }

  noteFile(botId: string, now: number): void {
    this.db.prepare("INSERT INTO file_sends (bot_id, at) VALUES (?, ?)").run(botId, now);
    this.db.prepare("DELETE FROM file_sends WHERE at <= ?").run(now - HOUR_MS);
  }
}
