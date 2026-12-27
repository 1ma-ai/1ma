import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type Database from "better-sqlite3";
import {
  appearanceSchema,
  chatDefaultsSchema,
  lookSchema,
  newChatSchema,
  tags,
  type Arrangement,
  type BotSection,
  type Assignment,
  type BotDetail,
  type BotMember,
  type BotSummary,
  type Actor,
  type BotEvent,
  type BotThread,
  type ChatDefaults,
  type CreateBotInput,
  type Cursor,
  type Look,
  type NewChat,
  type ReleasedBot,
  type ReleasedDetail,
  type UpdateBotInput,
} from "./contract.js";
import { randomLook } from "./appearance.js";
import { avatarDataUrl, legacyOf, lookOf, lookOfBot } from "./avatar.js";
import { CHAT_LEDGER_BOT_TABLES, CHAT_LEDGER_TABLES } from "./chat/ledger.js";
import { CHAT_SCHEDULE_TABLES } from "./chat/schedule-tables.js";
import { BotsError } from "./errors.js";
import { HOUR_MS, SECTIONS_MAX } from "./limits.js";
import {
  HANDOFF_PURPOSE_COLUMN,
  KEY_HANDOFF_BOT_INDEX,
  KEY_HANDOFF_TABLE,
} from "./integration-keys.js";
import {
  SLACK_BOT_TABLES,
  SLACK_CHANNEL_TABLES,
  SLACK_INPUT_REQUESTER,
  SLACK_PEOPLE_TABLES,
  SLACK_PROMPT_TABLE,
  SLACK_TABLES,
} from "./slack/store.js";
import {
  TELEGRAM_ACCESS_TABLE,
  TELEGRAM_BOT_TABLES,
  TELEGRAM_GROUP_TABLES,
  TELEGRAM_MARKS_TABLE,
  TELEGRAM_PEOPLE_TABLE,
  TELEGRAM_PROMPT_TABLE,
  TELEGRAM_TABLES,
} from "./telegram/store.js";
import { chatStart } from "./new-chat.js";
import {
  holdRoutinesOf,
  removeRoutinesOf,
  ROUTINE_EVENT_TABLES,
  ROUTINE_TABLES,
} from "./routines/store.js";
import { OUTWARD_TABLES } from "./outward/schema.js";
import { agentText } from "../strings.js";

// The only owner of an installation without sign-in; migration 6 gives it every
// row written before rows had an owner.
export const INSTALLATION_OWNER = "installation";

const OWNED_TABLES = [
  "bots",
  "bot_threads",
  "chains",
  "thread_chains",
  "letters",
  "bot_events",
  "pending_letters",
  "pending_starts",
  "thread_assignment_decisions",
];
const UNUSED_CHAIN = `NOT EXISTS (SELECT 1 FROM thread_chains WHERE chain_id = chains.id)
  AND NOT EXISTS (SELECT 1 FROM letters WHERE chain_id = chains.id)
  AND NOT EXISTS (SELECT 1 FROM pending_letters WHERE chain_id = chains.id)`;
// Its letters name only removed bots on its side; what no letter names may be
// an exchange of a conversation that left its bot.
const ofRemovedBots = (table: string, column: string) => `
  WITH sides AS (
    SELECT from_thread AS thread_id, from_bot AS bot_id FROM letters
    UNION SELECT to_thread, to_bot FROM letters
  )
  DELETE FROM ${table} WHERE ${column} NOT IN (SELECT thread_id FROM bot_threads)
    AND ${column} IN (SELECT thread_id FROM sides)
    AND ${column} NOT IN (SELECT thread_id FROM sides WHERE bot_id IN (SELECT id FROM bots));`;
// The letter a waiting one was written with.
const WRITTEN_TOGETHER = `letters.chain_id = pending_letters.chain_id
  AND letters.to_thread = pending_letters.to_thread AND letters.sent_at = pending_letters.created_at`;

// An earlier version put back after this one still writes these tables, but
// not the columns added since; the database keeps them for every version.
const KEPT_BY_THE_DATABASE = `
  CREATE TRIGGER bots_hidden_at AFTER UPDATE OF hidden ON bots
    WHEN (NEW.hidden = 1) <> (NEW.hidden_at IS NOT NULL)
    BEGIN UPDATE bots SET hidden_at = CASE NEW.hidden WHEN 1 THEN NEW.updated_at END
      WHERE rowid = NEW.rowid; END;
  CREATE TRIGGER bot_threads_assignment AFTER INSERT ON bot_threads WHEN NEW.assignment = ''
    BEGIN UPDATE bot_threads SET assignment = lower(hex(randomblob(16)))
      WHERE thread_id = NEW.thread_id; END;
  CREATE TRIGGER letters_spend AFTER INSERT ON letters
    BEGIN INSERT INTO letter_spend (owner_id, bot_id, at)
      VALUES (NEW.owner_id, NEW.from_bot, NEW.sent_at); END;
  CREATE TRIGGER pending_letters_letter AFTER INSERT ON pending_letters WHEN NEW.letter_id IS NULL
    BEGIN UPDATE pending_letters SET letter_id = (SELECT MAX(id) FROM letters WHERE ${WRITTEN_TOGETHER})
      WHERE token = NEW.token; END;`;

export const MIGRATIONS = [
  `CREATE TABLE bots (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT '',
    appearance TEXT NOT NULL,
    instructions TEXT NOT NULL DEFAULT '',
    memory TEXT NOT NULL DEFAULT '',
    capabilities TEXT NOT NULL DEFAULT '[]',
    defaults TEXT,
    hidden INTEGER NOT NULL DEFAULT 0,
    reach TEXT,
    position REAL NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1,
    legacy_id TEXT UNIQUE,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE bot_threads (
    thread_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL REFERENCES bots(id) ON DELETE CASCADE,
    position REAL NOT NULL,
    started_from_bot INTEGER NOT NULL,
    completed_at INTEGER,
    bound_at INTEGER NOT NULL
  );
  CREATE INDEX bot_threads_by_bot ON bot_threads(bot_id, position);
  CREATE TABLE chains (
    id TEXT PRIMARY KEY,
    letters INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE thread_chains (
    thread_id TEXT PRIMARY KEY,
    chain_id TEXT NOT NULL REFERENCES chains(id)
  );
  CREATE TABLE letters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chain_id TEXT NOT NULL REFERENCES chains(id),
    from_bot TEXT NOT NULL,
    from_thread TEXT NOT NULL,
    to_bot TEXT NOT NULL,
    to_thread TEXT NOT NULL,
    sent_at INTEGER NOT NULL
  );
  CREATE INDEX letters_by_sender ON letters(from_bot, sent_at);
  CREATE TABLE bot_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    bot_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    actor_kind TEXT NOT NULL,
    actor_id TEXT,
    detail TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX bot_events_by_bot ON bot_events(bot_id, id);
  CREATE TABLE pending_letters (
    token TEXT PRIMARY KEY,
    chain_id TEXT NOT NULL REFERENCES chains(id),
    to_thread TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE pending_starts (
    token TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );`,
  `ALTER TABLE thread_chains ADD COLUMN owner_turn INTEGER`,
  `CREATE TABLE thread_assignment_decisions (thread_id TEXT PRIMARY KEY);
   INSERT INTO thread_assignment_decisions SELECT thread_id FROM bot_threads;`,
  `ALTER TABLE pending_starts ADD COLUMN beside TEXT NOT NULL DEFAULT '[]'`,
  `ALTER TABLE bot_threads ADD COLUMN assignment TEXT NOT NULL DEFAULT '';
   UPDATE bot_threads SET assignment = lower(hex(randomblob(16)));`,
  `${OWNED_TABLES.map(
    (table) =>
      `ALTER TABLE ${table} ADD COLUMN owner_id TEXT NOT NULL DEFAULT '${INSTALLATION_OWNER}';`,
  ).join("\n")}
  ALTER TABLE bots ADD COLUMN hidden_at INTEGER;
  UPDATE bots SET hidden_at = updated_at WHERE hidden = 1;
  ALTER TABLE bots ADD COLUMN order_revision INTEGER NOT NULL DEFAULT 0;
  UPDATE bot_threads SET position = ordered.place FROM (
    SELECT thread_id, ROW_NUMBER() OVER (PARTITION BY bot_id ORDER BY position, bound_at) AS place
    FROM bot_threads
  ) AS ordered WHERE ordered.thread_id = bot_threads.thread_id;
  CREATE INDEX bots_by_owner ON bots(owner_id, position);
  CREATE INDEX bots_by_name ON bots(owner_id, name);
  CREATE INDEX thread_chains_by_chain ON thread_chains(chain_id);
  CREATE INDEX letters_by_chain ON letters(chain_id);
  CREATE INDEX letters_by_recipient ON letters(to_bot);
  CREATE INDEX letters_by_time ON letters(sent_at);
  ALTER TABLE pending_letters ADD COLUMN letter_id INTEGER;
  UPDATE pending_letters SET letter_id = (SELECT MAX(id) FROM letters WHERE ${WRITTEN_TOGETHER});
  CREATE INDEX pending_letters_by_letter ON pending_letters(letter_id);
  CREATE TABLE letter_spend (owner_id TEXT NOT NULL, bot_id TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE INDEX letter_spend_by_bot ON letter_spend(owner_id, bot_id, at);
  INSERT INTO letter_spend SELECT owner_id, from_bot, sent_at FROM letters
    WHERE sent_at > (SELECT MAX(sent_at) FROM letters) - ${HOUR_MS};
  CREATE INDEX bot_events_by_time ON bot_events(at);
  CREATE INDEX pending_letters_by_chain ON pending_letters(chain_id);
  CREATE INDEX pending_letters_by_recipient ON pending_letters(to_thread);
  ${ofRemovedBots("thread_chains", "thread_id")}
  ${ofRemovedBots("pending_letters", "to_thread")}
  DELETE FROM bot_events WHERE bot_id NOT IN (SELECT id FROM bots);
  DELETE FROM letters WHERE from_bot NOT IN (SELECT id FROM bots) OR to_bot NOT IN (SELECT id FROM bots);
  DELETE FROM pending_starts WHERE bot_id NOT IN (SELECT id FROM bots);
  DELETE FROM chains WHERE ${UNUSED_CHAIN};
  ${KEPT_BY_THE_DATABASE}`,
  `ALTER TABLE bots ADD COLUMN new_chat TEXT NOT NULL DEFAULT '{}'`,
  `CREATE TABLE bot_sections (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    position INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, id)
  );
  ALTER TABLE bots ADD COLUMN section_id TEXT;`,
  ROUTINE_TABLES,
  `ALTER TABLE bots ADD COLUMN goal TEXT NOT NULL DEFAULT ''`,
  ROUTINE_EVENT_TABLES,
  KEY_HANDOFF_TABLE,
  HANDOFF_PURPOSE_COLUMN,
  TELEGRAM_TABLES,
  KEY_HANDOFF_BOT_INDEX,
  TELEGRAM_PROMPT_TABLE,
  TELEGRAM_PEOPLE_TABLE,
  TELEGRAM_MARKS_TABLE,
  TELEGRAM_GROUP_TABLES,
  SLACK_TABLES,
  TELEGRAM_ACCESS_TABLE,
  SLACK_PROMPT_TABLE,
  `ALTER TABLE telegram_bots ADD COLUMN phone_hash TEXT;
  ALTER TABLE bots ADD COLUMN package_id TEXT;
  ALTER TABLE bots ADD COLUMN package_state TEXT;
  CREATE UNIQUE INDEX bots_by_package ON bots(owner_id,package_id) WHERE package_id IS NOT NULL;`,
  SLACK_PEOPLE_TABLES,
  OUTWARD_TABLES,
  `CREATE TABLE company_intake (paused INTEGER NOT NULL CHECK(paused IN (0,1)));
  INSERT INTO company_intake VALUES(0);`,
  SLACK_CHANNEL_TABLES,
  SLACK_INPUT_REQUESTER,
  CHAT_LEDGER_TABLES,
  `ALTER TABLE routine_runs ADD COLUMN telegram_claimed INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE telegram_schedules (
    owner_id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    chat_id INTEGER NOT NULL,
    conversation_key TEXT NOT NULL,
    requester_id INTEGER NOT NULL,
    requester_name TEXT NOT NULL,
    pending TEXT,
    active TEXT,
    PRIMARY KEY (owner_id, routine_id),
    FOREIGN KEY (owner_id, routine_id) REFERENCES routines(owner_id, id) ON DELETE CASCADE
  );`,
  CHAT_SCHEDULE_TABLES,
  `DROP INDEX slack_events_received;
  CREATE INDEX slack_events_pending ON slack_events(bot_id, received_at) WHERE payload IS NOT NULL;
  CREATE INDEX slack_events_handled ON slack_events(received_at) WHERE payload IS NULL;`,
  `CREATE INDEX bot_threads_open ON bot_threads(owner_id, thread_id) WHERE completed_at IS NULL;`,
];

interface SummaryRow {
  id: string;
  name: string;
  role: string;
  appearance: string;
  capabilities: string;
  hidden: number;
  section_id: string | null;
}

interface BotRow extends SummaryRow {
  goal: string;
  instructions: string;
  memory: string;
  defaults: string | null;
  hidden_at: number | null;
  new_chat: string;
  reach: string | null;
  revision: number;
  order_revision: number;
  package_state: string | null;
}

interface ThreadRow {
  thread_id: string;
  bot_id: string;
  position: number;
  started_from_bot: number;
  completed_at: number | null;
  bound_at: number;
  assignment: string;
}

type ThreadPlace =
  | "first"
  | "last"
  | { before: string | undefined }
  | { after: string | undefined };

export interface MoveTarget {
  threadId: string;
  placement: "before" | "after";
}

export interface MemberRow {
  threadId: string;
  botId: string;
  completedAt: number | null;
  hiddenAt: number | null;
  assignment: string;
}

const PENDING_START_TTL_MS = 24 * 60 * 60 * 1000;
const SUMMARY_COLUMNS = "id, name, role, appearance, capabilities, hidden, section_id";

// Names of changes beside the tags: a thread came to another one, and a
// conversation was brought back, marked or not.
export const childrenOf = (threadId: string) => `children:${threadId}`;
export const broughtBack = (threadId: string) => `brought-back:${threadId}`;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function toMember(row: ThreadRow): BotMember {
  return {
    botId: row.bot_id,
    startedFromBot: row.started_from_bot === 1,
    completed: row.completed_at !== null,
    position: row.position,
    assignment: row.assignment,
  };
}

function toReleasedThread(row: ThreadRow): ReleasedBot["threads"][number] {
  return {
    threadId: row.thread_id,
    startedFromBot: row.started_from_bot === 1,
    completed: row.completed_at !== null,
    assignment: row.assignment,
  };
}

// The column keeps the old appearance beside the look, so a 1ma-bots
// released before looks, put back, still reads it.
function storedLook(look: Look): string {
  return JSON.stringify({ ...legacyOf(look), look });
}

function lookIn(raw: string): Look {
  const stored = JSON.parse(raw) as { look?: unknown };
  const look = lookSchema.safeParse(stored.look);
  return look.success ? look.data : lookOf(appearanceSchema.parse(stored));
}

function toSummary(row: SummaryRow): BotSummary {
  const look = lookIn(row.appearance);
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    appearance: legacyOf(look),
    look,
    capabilities: JSON.parse(row.capabilities) as string[],
    hidden: row.hidden === 1,
    sectionId: row.section_id,
  };
}

// A client released before looks sends the old appearance.
const lookFrom = (input: CreateBotInput | UpdateBotInput): Look | undefined =>
  input.look ?? (input.appearance === undefined ? undefined : lookOf(input.appearance));

const parseReach = (raw: string | null) => (raw === null ? null : (JSON.parse(raw) as string[]));

function parseDefaults(raw: string | null): ChatDefaults | null {
  if (raw === null) return null;
  const parsed = chatDefaultsSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : null;
}

function parseNewChat(raw: string): NewChat {
  const parsed = newChatSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : {};
}

export class BotStore {
  private readonly watchers = new Set<string[]>();
  private readonly stale = new Set<string>();

  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number,
    readonly owner: string,
    private readonly onChange: (tags: readonly string[]) => void,
  ) {}

  // A list that grows with everything that changes, while it is watched: what
  // this store writes and what bb tells about its threads.
  watch(): string[] {
    const changes: string[] = [];
    this.watchers.add(changes);
    return changes;
  }

  unwatch(changes: string[]): void {
    this.watchers.delete(changes);
  }

  noteChange(...changed: readonly string[]): void {
    for (const changes of this.watchers) changes.push(...changed);
  }

  // What other parts of the plugin write in this store's database.
  changed(...changed: readonly string[]): void {
    this.mark(...changed);
  }

  // Told once per outermost transaction, after it is written.
  private mark(...changed: readonly string[]): void {
    this.noteChange(...changed);
    for (const tag of changed) this.stale.add(tag);
    if (!this.db.inTransaction) this.tell();
  }

  private tell(): void {
    const changed = [...this.stale];
    this.stale.clear();
    if (changed.length > 0) this.onChange(changed);
  }

  private row(botId: string): BotRow | undefined {
    return this.db
      .prepare<[string, string], BotRow>("SELECT * FROM bots WHERE owner_id = ? AND id = ?")
      .get(this.owner, botId);
  }

  private requireRow(botId: string): BotRow {
    const row = this.row(botId);
    if (!row) throw new BotsError("not_found", `No bot with id ${botId}`);
    return row;
  }

  private detail(row: BotRow): BotDetail {
    const defaults = parseDefaults(row.defaults);
    const newChat = parseNewChat(row.new_chat);
    return {
      ...toSummary(row),
      reach: parseReach(row.reach),
      conversations: this.db
        .prepare<[string, string], { n: number }>(
          "SELECT COUNT(*) AS n FROM bot_threads WHERE owner_id = ? AND bot_id = ?",
        )
        .get(this.owner, row.id)!.n,
      goal: row.goal,
      instructions: row.instructions,
      memory: row.memory,
      memorySha256: sha256(row.memory),
      defaults,
      newChat,
      start: chatStart(newChat, defaults),
      revision: row.revision,
    };
  }

  list(): BotSummary[] {
    return this.db
      .prepare<[string], SummaryRow>(
        `SELECT ${SUMMARY_COLUMNS} FROM bots WHERE owner_id = ? ORDER BY position, created_at`,
      )
      .all(this.owner)
      .map(toSummary);
  }

  get(botId: string): BotDetail {
    return this.detail(this.requireRow(botId));
  }

  released(): ReleasedBot[] {
    const threads = new Map<string, ReleasedBot["threads"]>();
    for (const row of this.db
      .prepare<[string], ThreadRow>(
        "SELECT * FROM bot_threads WHERE owner_id = ? ORDER BY position",
      )
      .all(this.owner)) {
      const ofBot = threads.get(row.bot_id) ?? [];
      threads.set(row.bot_id, ofBot);
      ofBot.push(toReleasedThread(row));
    }
    return this.db
      .prepare<[string], BotRow>(
        "SELECT * FROM bots WHERE owner_id = ? ORDER BY position, created_at",
      )
      .all(this.owner)
      .map((row) => {
        const bot = toSummary(row);
        return {
          ...bot,
          avatar: avatarDataUrl(lookOfBot(bot)),
          reach: parseReach(row.reach),
          threads: threads.get(row.id) ?? [],
        };
      });
  }

  releasedDetail(botId: string): ReleasedDetail {
    const { conversations: _, ...bot } = this.get(botId);
    return {
      ...bot,
      avatar: avatarDataUrl(lookOfBot(bot)),
      threads: this.db
        .prepare<[string, string], ThreadRow>(
          "SELECT * FROM bot_threads WHERE owner_id = ? AND bot_id = ? ORDER BY position",
        )
        .all(this.owner, botId)
        .map(toReleasedThread),
    };
  }

  hiddenAt(botId: string): number | null {
    return this.row(botId)?.hidden_at ?? null;
  }

  // Which order of the bot's conversations this is; every change of it counts.
  orderRevision(botId: string): number {
    const row = this.db
      .prepare<[string, string], Pick<BotRow, "order_revision">>(
        "SELECT order_revision FROM bots WHERE owner_id = ? AND id = ?",
      )
      .get(this.owner, botId);
    return row?.order_revision ?? 0;
  }

  private noteOrder(botId: string): void {
    this.db
      .prepare("UPDATE bots SET order_revision = order_revision + 1 WHERE owner_id = ? AND id = ?")
      .run(this.owner, botId);
  }

  forAgent(botId: string) {
    const row = this.row(botId);
    return row ? { bot: this.detail(row), packageState: row.package_state } : null;
  }

  find(botId: string): BotDetail | null {
    const row = this.row(botId);
    return row ? this.detail(row) : null;
  }

  namesOf(botIds: string[]): Map<string, string> {
    if (botIds.length === 0) return new Map();
    const rows = this.db
      .prepare<[string, string], { id: string; name: string }>(
        "SELECT id, name FROM bots WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?))",
      )
      .all(this.owner, JSON.stringify(botIds));
    return new Map(rows.map(({ id, name }) => [id, name]));
  }

  // At most two: enough to tell one bot of this name from several.
  idsNamed(name: string): string[] {
    return this.db
      .prepare<[string, string], { id: string }>(
        "SELECT id FROM bots WHERE owner_id = ? AND name = ? LIMIT 2",
      )
      .all(this.owner, name)
      .map((row) => row.id);
  }

  // The bots this one may write to, hidden ones aside, in the sidebar's order.
  peers(bot: BotDetail, limit: number): { listed: BotSummary[]; total: number } {
    const where = `FROM bots WHERE owner_id = ? AND id <> ? AND hidden = 0
      AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`;
    const reach = bot.reach === null ? null : JSON.stringify(bot.reach);
    const args: [string, string, string | null, string | null] = [this.owner, bot.id, reach, reach];
    return {
      listed: this.db
        .prepare<[...typeof args, number], SummaryRow>(
          `SELECT ${SUMMARY_COLUMNS} ${where} ORDER BY position, created_at LIMIT ?`,
        )
        .all(...args, limit)
        .map(toSummary),
      total: this.db
        .prepare<typeof args, { n: number }>(`SELECT COUNT(*) AS n ${where}`)
        .get(...args)!.n,
    };
  }

  conversationCounts(): Map<string, number> {
    const rows = this.db
      .prepare<[string], { bot_id: string; n: number }>(
        "SELECT bot_id, COUNT(*) AS n FROM bot_threads WHERE owner_id = ? GROUP BY bot_id",
      )
      .all(this.owner);
    return new Map(rows.map((row) => [row.bot_id, row.n]));
  }

  create(input: CreateBotInput, look: Look = randomLook()): BotDetail {
    const id = `bot_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const now = this.now();
    const last = this.db
      .prepare<[string], { p: number | null }>(
        "SELECT MAX(position) AS p FROM bots WHERE owner_id = ?",
      )
      .get(this.owner);
    this.db
      .prepare(
        `INSERT INTO bots (owner_id, id, name, role, appearance, goal, instructions, capabilities, new_chat, position, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.owner,
        id,
        input.name,
        input.role ?? "",
        storedLook(lookFrom(input) ?? look),
        input.goal ?? "",
        input.instructions ?? "",
        JSON.stringify(input.capabilities ?? []),
        JSON.stringify(input.newChat ?? {}),
        (last?.p ?? -1) + 1,
        now,
        now,
      );
    this.mark(tags.bots);
    return this.get(id);
  }

  update(input: UpdateBotInput): BotDetail {
    return this.transaction(() => {
      const row = this.requireRow(input.botId);
      if (row.revision !== input.expectedRevision) {
        throw new BotsError(
          "conflict",
          `The bot changed since revision ${input.expectedRevision}; read it again`,
        );
      }
      const look = lookFrom(input);
      const next: BotRow = {
        ...row,
        name: input.name ?? row.name,
        role: input.role ?? row.role,
        appearance: look === undefined ? row.appearance : storedLook(look),
        capabilities: input.capabilities
          ? JSON.stringify([...new Set(input.capabilities)])
          : row.capabilities,
        goal: input.goal ?? row.goal,
        instructions: input.instructions ?? row.instructions,
        memory: input.memory ?? row.memory,
        hidden: input.hidden === undefined ? row.hidden : Number(input.hidden),
        reach:
          input.reach === undefined
            ? row.reach
            : input.reach === null
              ? null
              : JSON.stringify([...new Set(input.reach)].filter((id) => id !== row.id)),
        defaults: input.clearDefaults ? null : row.defaults,
        new_chat: input.newChat ? JSON.stringify(input.newChat) : row.new_chat,
        section_id: input.sectionId === undefined ? row.section_id : input.sectionId,
      };
      if (next.section_id !== row.section_id && next.section_id !== null)
        this.requireSection(next.section_id);
      if (next.hidden !== row.hidden) {
        next.hidden_at = next.hidden === 1 ? this.now() : null;
        holdRoutinesOf(this, row.id, next.hidden === 1, this.now());
      }
      this.db
        .prepare(
          `UPDATE bots SET name = ?, role = ?, appearance = ?, capabilities = ?, goal = ?, instructions = ?,
             memory = ?, hidden = ?, hidden_at = ?, reach = ?, defaults = ?, new_chat = ?,
             section_id = ?, revision = revision + 1, updated_at = ?
           WHERE owner_id = ? AND id = ?`,
        )
        .run(
          next.name,
          next.role,
          next.appearance,
          next.capabilities,
          next.goal,
          next.instructions,
          next.memory,
          next.hidden,
          next.hidden_at,
          next.reach,
          next.defaults,
          next.new_chat,
          next.section_id,
          this.now(),
          this.owner,
          row.id,
        );
      this.mark(tags.bot(row.id));
      const inList = [
        "name",
        "role",
        "appearance",
        "capabilities",
        "hidden",
        "section_id",
      ] as const;
      if (inList.some((column) => next[column] !== row[column])) this.mark(tags.bots);
      if (next.new_chat !== row.new_chat) this.mark(tags.routines);
      return this.get(row.id);
    });
  }

  writeMemory(botId: string, content: string, expectedSha256: string): BotDetail {
    return this.transaction(() => {
      const row = this.requireRow(botId);
      if (sha256(row.memory) !== expectedSha256) {
        throw new BotsError(
          "conflict",
          "Memory changed since it was read; read it again and merge",
        );
      }
      this.db
        .prepare(
          "UPDATE bots SET memory = ?, revision = revision + 1, updated_at = ? WHERE owner_id = ? AND id = ?",
        )
        .run(content, this.now(), this.owner, botId);
      this.mark(tags.bot(botId));
      return this.get(botId);
    });
  }

  // Hiding is a sidebar choice, not an edit of the bot's content, so it needs
  // no revision; it still bumps the revision so an open editor sees it.
  setHidden(botId: string, hidden: boolean, actor: Actor): boolean {
    return this.transaction(() => {
      const row = this.requireRow(botId);
      if ((row.hidden === 1) === hidden) return false;
      const now = this.now();
      this.db
        .prepare(
          "UPDATE bots SET hidden = ?, hidden_at = ?, revision = revision + 1, updated_at = ? WHERE owner_id = ? AND id = ?",
        )
        .run(Number(hidden), hidden ? now : null, now, this.owner, botId);
      holdRoutinesOf(this, botId, hidden, now);
      this.mark(tags.bots, tags.bot(botId));
      this.record({ botId, kind: hidden ? "bot.hidden" : "bot.shown", actor });
      return true;
    });
  }

  saveDefaults(botId: string, defaults: ChatDefaults): void {
    this.db
      .prepare("UPDATE bots SET defaults = ?, updated_at = ? WHERE owner_id = ? AND id = ?")
      .run(JSON.stringify(defaults), this.now(), this.owner, botId);
    this.mark(tags.bot(botId));
  }

  // Everything kept for the bot goes with it, its routines and their runs too,
  // except letters still in bb's queue; its conversations stay in bb.
  remove(botId: string): void {
    this.transaction(() => {
      this.requireRow(botId);
      const left = [
        ...this.db
          .prepare<[string, string, string], { chain_id: string }>(
            `DELETE FROM thread_chains WHERE owner_id = ? AND thread_id IN (
               SELECT thread_id FROM bot_threads WHERE owner_id = ? AND bot_id = ?
             ) RETURNING chain_id`,
          )
          .all(this.owner, this.owner, botId),
        ...this.db
          .prepare<[string, string, string], { chain_id: string }>(
            "DELETE FROM letters WHERE owner_id = ? AND (from_bot = ? OR to_bot = ?) RETURNING chain_id",
          )
          .all(this.owner, botId, botId),
      ];
      for (const table of [...TELEGRAM_BOT_TABLES, ...SLACK_BOT_TABLES, ...CHAT_LEDGER_BOT_TABLES])
        this.db
          .prepare(
            `DELETE FROM ${table} WHERE bot_id IN (SELECT id FROM bots WHERE owner_id = ? AND id = ?)`,
          )
          .run(this.owner, botId);
      for (const sql of [
        "DELETE FROM bot_events WHERE owner_id = ? AND bot_id = ?",
        "DELETE FROM pending_starts WHERE owner_id = ? AND bot_id = ?",
        "DELETE FROM bot_threads WHERE owner_id = ? AND bot_id = ?",
        "DELETE FROM bots WHERE owner_id = ? AND id = ?",
      ])
        this.db.prepare(sql).run(this.owner, botId);
      removeRoutinesOf(this, botId);
      this.dropUnusedChains(left);
      this.mark(
        tags.bots,
        tags.bot(botId),
        tags.conversations(botId),
        tags.members(botId),
        tags.events(botId),
      );
    });
  }

  // Of the exchanges these rows were in, those nothing is in any more.
  dropUnusedChains(left: readonly { chain_id: string }[]): void {
    this.db
      .prepare(
        `DELETE FROM chains WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?)) AND ${UNUSED_CHAIN}`,
      )
      .run(this.owner, JSON.stringify(left.map((row) => row.chain_id)));
  }

  // Deletes at most `limit` old rows of each journal; false when there were none.
  // A letter still in bb's queue is not history, however old.
  dropHistory(before: number, limit: number): boolean {
    return this.transaction(() => {
      const events = this.db
        .prepare<[string, number, number], { bot_id: string }>(
          `DELETE FROM bot_events WHERE id IN (
             SELECT id FROM bot_events WHERE owner_id = ? AND at < ? LIMIT ?
           ) RETURNING bot_id`,
        )
        .all(this.owner, before, limit);
      const letters = this.db
        .prepare<[string, number, number], { chain_id: string }>(
          `DELETE FROM letters WHERE id IN (
             SELECT id FROM letters WHERE owner_id = ? AND sent_at < ?
             AND NOT EXISTS (SELECT 1 FROM pending_letters WHERE letter_id = letters.id) LIMIT ?
           ) RETURNING chain_id`,
        )
        .all(this.owner, before, limit);
      this.dropUnusedChains(letters);
      this.mark(...new Set(events.map((row) => tags.events(row.bot_id))));
      return events.length + letters.length > 0;
    });
  }

  reorderBots(botIds: readonly string[], seen: readonly string[]): void {
    this.transaction(() => {
      const current = this.list().map((bot) => bot.id);
      if (!isDeepStrictEqual(current, seen))
        throw new BotsError("conflict", agentText.botsReordered);
      requireSameSet(botIds, current);
      const write = this.db.prepare("UPDATE bots SET position = ? WHERE owner_id = ? AND id = ?");
      botIds.forEach((id, index) => write.run(index, this.owner, id));
      this.mark(tags.bots);
    });
  }

  sections(): BotSection[] {
    return this.db
      .prepare<[string], BotSection>(
        "SELECT id, name FROM bot_sections WHERE owner_id = ? ORDER BY position, created_at",
      )
      .all(this.owner);
  }

  private requireSection(sectionId: string): void {
    if (!this.sections().some((section) => section.id === sectionId))
      throw new BotsError("not_found", agentText.noSuchSection);
  }

  createSection(name: string): BotSection {
    return this.transaction(() => {
      const count = this.sections().length;
      if (count >= SECTIONS_MAX)
        throw new BotsError("invalid", agentText.tooManySections(SECTIONS_MAX));
      const section = { id: `sec_${randomUUID().replaceAll("-", "").slice(0, 16)}`, name };
      this.db
        .prepare(
          "INSERT INTO bot_sections (owner_id, id, name, position, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(this.owner, section.id, name, count, this.now());
      this.mark(tags.bots);
      return section;
    });
  }

  renameSection(sectionId: string, name: string): void {
    this.transaction(() => {
      this.requireSection(sectionId);
      this.db
        .prepare("UPDATE bot_sections SET name = ? WHERE owner_id = ? AND id = ?")
        .run(name, this.owner, sectionId);
      this.mark(tags.bots);
    });
  }

  removeSection(sectionId: string): void {
    this.transaction(() => {
      this.requireSection(sectionId);
      this.db
        .prepare("UPDATE bots SET section_id = NULL WHERE owner_id = ? AND section_id = ?")
        .run(this.owner, sectionId);
      this.db
        .prepare("DELETE FROM bot_sections WHERE owner_id = ? AND id = ?")
        .run(this.owner, sectionId);
      this.renumberSections();
      this.mark(tags.bots);
    });
  }

  private renumberSections(): void {
    const write = this.db.prepare(
      "UPDATE bot_sections SET position = ? WHERE owner_id = ? AND id = ?",
    );
    this.sections().forEach(({ id }, index) => write.run(index, this.owner, id));
  }

  arrangement(): Arrangement {
    return {
      sectionIds: this.sections().map((section) => section.id),
      bots: this.list().map((bot) => ({ botId: bot.id, sectionId: bot.sectionId ?? null })),
    };
  }

  // The sections and bots as the owner put them, when they are where the
  // window showed them.
  arrange(next: Arrangement, seen: Arrangement): void {
    this.transaction(() => {
      const current = this.arrangement();
      if (!isDeepStrictEqual(current, seen))
        throw new BotsError("conflict", agentText.botsReordered);
      requireSameSet(next.sectionIds, current.sectionIds);
      requireSameSet(
        next.bots.map((bot) => bot.botId),
        current.bots.map((bot) => bot.botId),
      );
      const sections = new Set(current.sectionIds);
      if (next.bots.some((bot) => bot.sectionId !== null && !sections.has(bot.sectionId)))
        throw new BotsError("not_found", agentText.noSuchSection);
      const placeSection = this.db.prepare(
        "UPDATE bot_sections SET position = ? WHERE owner_id = ? AND id = ?",
      );
      next.sectionIds.forEach((id, index) => placeSection.run(index, this.owner, id));
      const placeBot = this.db.prepare(
        "UPDATE bots SET position = ?, section_id = ? WHERE owner_id = ? AND id = ?",
      );
      next.bots.forEach(({ botId, sectionId }, index) =>
        placeBot.run(index, sectionId, this.owner, botId),
      );
      this.mark(tags.bots);
    });
  }

  private threadRow(threadId: string): ThreadRow | undefined {
    return this.db
      .prepare<[string, string], ThreadRow>(
        "SELECT * FROM bot_threads WHERE owner_id = ? AND thread_id = ?",
      )
      .get(this.owner, threadId);
  }

  botOfThread(threadId: string): string | null {
    return this.threadRow(threadId)?.bot_id ?? null;
  }

  boundAt(threadId: string): number | null {
    return this.threadRow(threadId)?.bound_at ?? null;
  }

  assignmentOf(threadId: string): Assignment | null {
    const row = this.threadRow(threadId);
    return row ? { botId: row.bot_id, assignment: row.assignment } : null;
  }

  completedAt(threadId: string): number | null {
    return this.threadRow(threadId)?.completed_at ?? null;
  }

  members(threadIds: readonly string[]): Map<string, BotMember> {
    if (threadIds.length === 0) return new Map();
    const rows = this.db
      .prepare<[string, string], ThreadRow>(
        "SELECT * FROM bot_threads WHERE owner_id = ? AND thread_id IN (SELECT value FROM json_each(?))",
      )
      .all(this.owner, JSON.stringify(threadIds));
    return new Map(rows.map((row) => [row.thread_id, toMember(row)]));
  }

  // A page of every bot's conversations, for the passes over all of them.
  memberPage(after: string, limit: number, options: { open?: true } = {}): MemberRow[] {
    return this.db
      .prepare<[string, string, number], MemberRow>(
        `SELECT thread_id AS threadId, bot_id AS botId, completed_at AS completedAt,
           bots.hidden_at AS hiddenAt, assignment
         FROM bot_threads JOIN bots ON bots.id = bot_threads.bot_id
         WHERE bot_threads.owner_id = ? AND thread_id > ? ${options.open ? "AND completed_at IS NULL" : ""}
         ORDER BY thread_id LIMIT ?`,
      )
      .all(this.owner, after, limit);
  }

  threadIdsOf(botId: string): string[] {
    return this.db
      .prepare<[string, string], { thread_id: string }>(
        "SELECT thread_id FROM bot_threads WHERE owner_id = ? AND bot_id = ? ORDER BY position",
      )
      .all(this.owner, botId)
      .map((row) => row.thread_id);
  }

  threads(
    botId: string,
    page: { from: "first" | "last"; after: Cursor | null; limit: number },
  ): { threads: BotThread[]; next: Cursor | null } {
    const order = this.orderRevision(botId);
    if (page.after !== null && page.after.order !== order)
      throw new BotsError("conflict", agentText.orderChanged);
    const [beyond, direction] = page.from === "first" ? [">", "ASC"] : ["<", "DESC"];
    const rows = this.db
      .prepare<(string | number)[], ThreadRow>(
        `SELECT * FROM bot_threads WHERE owner_id = ? AND bot_id = ?
         ${page.after === null ? "" : `AND position ${beyond} ?`}
         ORDER BY position ${direction} LIMIT ?`,
      )
      .all(
        this.owner,
        botId,
        ...(page.after === null ? [] : [page.after.position]),
        page.limit + 1,
      );
    const shown = rows.slice(0, page.limit);
    return {
      threads: shown.map((row) => {
        const { botId: _, ...thread } = toMember(row);
        return { threadId: row.thread_id, ...thread };
      }),
      next: rows.length > shown.length ? { order, position: shown.at(-1)!.position } : null,
    };
  }

  bind(
    threadId: string,
    botId: string,
    options: { startedFromBot: boolean; place: ThreadPlace; boundAt?: number },
  ): void {
    this.transaction(() => {
      this.requireRow(botId);
      this.unbind(threadId);
      const [position] = this.positions(botId, 1, options.place);
      this.db
        .prepare(
          `INSERT INTO bot_threads
             (owner_id, thread_id, bot_id, position, started_from_bot, completed_at, bound_at, assignment)
           VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          this.owner,
          threadId,
          botId,
          position,
          Number(options.startedFromBot),
          options.boundAt ?? this.now(),
          randomUUID(),
        );
      this.noteOrder(botId);
      this.mark(tags.thread(threadId), tags.conversations(botId));
    });
  }

  hasAssignmentDecision(threadId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM thread_assignment_decisions WHERE owner_id = ? AND thread_id = ?")
        .get(this.owner, threadId) !== undefined
    );
  }

  recordAssignmentDecision(threadId: string): boolean {
    return (
      this.db
        .prepare(
          "INSERT OR IGNORE INTO thread_assignment_decisions (owner_id, thread_id) VALUES (?, ?)",
        )
        .run(this.owner, threadId).changes > 0
    );
  }

  // A continuation is top-level: it stands before the branch its source is in,
  // and the bot's conversations in that branch come back from Done.
  bindContinuation(
    threadId: string,
    sourceThreadId: string,
    sourceBranch: readonly string[],
    startedFromBot: boolean,
    boundAt?: number,
  ): boolean {
    return this.transaction(() => {
      if (this.hasAssignmentDecision(threadId)) return false;
      const botId = this.botOfThread(sourceThreadId);
      if (botId === null) return false;
      this.recordAssignmentDecision(threadId);
      const place = { before: sourceBranch.at(-1) };
      this.bind(threadId, botId, { startedFromBot, place, boundAt });
      this.reopen(sourceBranch.filter((id) => this.botOfThread(id) === botId));
      return true;
    });
  }

  forgetThread(threadId: string): void {
    this.transaction(() => {
      this.unbind(threadId);
      this.recordAssignmentDecision(threadId);
      const left = [
        "DELETE FROM thread_chains WHERE owner_id = ? AND thread_id = ? RETURNING chain_id",
        "DELETE FROM pending_letters WHERE owner_id = ? AND to_thread = ? RETURNING chain_id",
      ].flatMap((sql) =>
        this.db.prepare<[string, string], { chain_id: string }>(sql).all(this.owner, threadId),
      );
      this.dropUnusedChains(left);
    });
  }

  // A page of the conversations that are in an exchange and in no bot.
  strayLinks(after: string, limit: number): string[] {
    return this.db
      .prepare<[string, string, number], { thread_id: string }>(
        `SELECT thread_id FROM thread_chains WHERE owner_id = ? AND thread_id > ?
         AND thread_id NOT IN (SELECT thread_id FROM bot_threads) ORDER BY thread_id LIMIT ?`,
      )
      .all(this.owner, after, limit)
      .map((row) => row.thread_id);
  }

  // The bot the conversation was in.
  unbind(threadId: string): string | null {
    const left = this.db
      .prepare<[string, string], { bot_id: string }>(
        "DELETE FROM bot_threads WHERE owner_id = ? AND thread_id = ? RETURNING bot_id",
      )
      .get(this.owner, threadId);
    if (left === undefined) return null;
    this.noteOrder(left.bot_id);
    this.mark(tags.thread(threadId), tags.conversations(left.bot_id));
    return left.bot_id;
  }

  // The conversations to move in their current order, when all of them and the
  // target are the bot's.
  requireMovable(botId: string, threadIds: readonly string[], target: MoveTarget): string[] {
    const members = this.members([...threadIds, target.threadId]);
    const positionOf = (threadId: string) => {
      const member = members.get(threadId);
      if (member?.botId !== botId) throw new BotsError("invalid", agentText.moveElsewhere);
      return member.position;
    };
    positionOf(target.threadId);
    if (threadIds.includes(target.threadId))
      throw new BotsError("invalid", agentText.moveElsewhere);
    return [...new Set(threadIds)]
      .map((threadId) => ({ threadId, position: positionOf(threadId) }))
      .sort((a, b) => a.position - b.position)
      .map(({ threadId }) => threadId);
  }

  moveThreads(botId: string, threadIds: readonly string[], target: MoveTarget): void {
    this.transaction(() => {
      const moved = this.requireMovable(botId, threadIds, target);
      const positions = this.positions(
        botId,
        moved.length,
        target.placement === "before" ? { before: target.threadId } : { after: target.threadId },
      );
      const write = this.db.prepare(
        "UPDATE bot_threads SET position = ? WHERE owner_id = ? AND thread_id = ?",
      );
      moved.forEach((threadId, index) => write.run(positions[index], this.owner, threadId));
      this.noteOrder(botId);
      this.mark(tags.conversations(botId), ...moved.map(tags.thread));
    });
  }

  // Positions for so many conversations at a place of the bot's order. When the
  // numbers between the neighbours run out, the order is numbered anew first.
  private positions(botId: string, count: number, place: ThreadPlace): number[] {
    const free = positionsBetween(...this.neighbours(botId, place), count);
    if (free !== null) return free;
    this.db
      .prepare(
        `UPDATE bot_threads SET position = ordered.place FROM (
           SELECT thread_id, ROW_NUMBER() OVER (ORDER BY position) AS place
           FROM bot_threads WHERE owner_id = ? AND bot_id = ?
         ) AS ordered WHERE ordered.thread_id = bot_threads.thread_id`,
      )
      .run(this.owner, botId);
    this.mark(tags.members(botId));
    return positionsBetween(...this.neighbours(botId, place), count)!;
  }

  // The positions a place lies between. A conversation that left the bot
  // meanwhile holds no place: first then.
  private neighbours(botId: string, place: ThreadPlace): [number | null, number | null] {
    const nearest = (direction: "ASC" | "DESC", beyond: number | null) =>
      this.db
        .prepare<(string | number)[], { position: number }>(
          `SELECT position FROM bot_threads
           WHERE owner_id = ? AND bot_id = ?
           ${beyond === null ? "" : `AND position ${direction === "ASC" ? ">" : "<"} ?`}
           ORDER BY position ${direction} LIMIT 1`,
        )
        .get(this.owner, botId, ...(beyond === null ? [] : [beyond]))?.position ?? null;
    if (place === "last") return [nearest("DESC", null), null];
    if (place === "first") return [null, nearest("ASC", null)];
    const [threadId, after] = "after" in place ? [place.after, true] : [place.before, false];
    const beside = threadId === undefined ? undefined : this.threadRow(threadId);
    if (beside?.bot_id !== botId) return [null, nearest("ASC", null)];
    return after
      ? [beside.position, nearest("ASC", beside.position)]
      : [nearest("DESC", beside.position), beside.position];
  }

  complete(threadId: string): void {
    this.markWritten(
      threadId,
      this.db
        .prepare<[number, string, string], { bot_id: string }>(
          `UPDATE bot_threads SET completed_at = ?
           WHERE owner_id = ? AND thread_id = ? AND completed_at IS NULL RETURNING bot_id`,
        )
        .get(this.now(), this.owner, threadId),
    );
  }

  // Bringing back a conversation that is not marked counts too: whoever is
  // about to mark it must see that.
  reopen(threadIds: readonly string[]): void {
    const clear = this.db.prepare<[string, string], { bot_id: string }>(
      `UPDATE bot_threads SET completed_at = NULL
       WHERE owner_id = ? AND thread_id = ? AND completed_at IS NOT NULL RETURNING bot_id`,
    );
    this.transaction(() => {
      for (const threadId of threadIds) {
        this.noteChange(broughtBack(threadId));
        this.markWritten(threadId, clear.get(this.owner, threadId));
      }
    });
  }

  private markWritten(threadId: string, written: { bot_id: string } | undefined): void {
    if (written !== undefined) this.mark(tags.thread(threadId), tags.conversations(written.bot_id));
  }

  canReach(fromBotId: string, toBotId: string): boolean {
    const reach = this.requireRow(fromBotId).reach;
    return reach === null || (JSON.parse(reach) as string[]).includes(toBotId);
  }

  // Nothing for a bot that was removed meanwhile.
  record(event: {
    botId: string;
    kind: string;
    actor: Actor;
    detail?: Record<string, unknown>;
  }): void {
    const { changes } = this.db
      .prepare(
        `INSERT INTO bot_events (owner_id, at, bot_id, kind, actor_kind, actor_id, detail)
         SELECT owner_id, ?, id, ?, ?, ?, ? FROM bots WHERE owner_id = ? AND id = ?`,
      )
      .run(
        this.now(),
        event.kind,
        event.actor.kind,
        event.actor.id,
        JSON.stringify(event.detail ?? {}),
        this.owner,
        event.botId,
      );
    if (changes > 0) this.mark(tags.events(event.botId));
  }

  events(botId: string, limit: number): BotEvent[] {
    return this.db
      .prepare<
        [string, string, number],
        {
          id: number;
          at: number;
          kind: string;
          actor_kind: Actor["kind"];
          actor_id: string | null;
          detail: string;
        }
      >(
        "SELECT id, at, kind, actor_kind, actor_id, detail FROM bot_events WHERE owner_id = ? AND bot_id = ? ORDER BY id DESC LIMIT ?",
      )
      .all(this.owner, botId, limit)
      .map((row) => ({
        id: row.id,
        at: row.at,
        kind: row.kind,
        actor: { kind: row.actor_kind, id: row.actor_id },
        detail: JSON.parse(row.detail) as Record<string, unknown>,
      }));
  }

  // beside: the bot's main conversation, or the branch a continuation's source is in.
  addPendingStart(botId: string, beside: readonly string[]): string {
    this.requireRow(botId);
    this.db
      .prepare("DELETE FROM pending_starts WHERE owner_id = ? AND created_at < ?")
      .run(this.owner, this.now() - PENDING_START_TTL_MS);
    const token = randomUUID();
    this.db
      .prepare(
        "INSERT INTO pending_starts (owner_id, token, bot_id, beside, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(this.owner, token, botId, JSON.stringify(beside), this.now());
    return token;
  }

  dropPendingStart(token: string): void {
    this.db
      .prepare("DELETE FROM pending_starts WHERE owner_id = ? AND token = ?")
      .run(this.owner, token);
  }

  bindNewConversation(threadId: string, botId: string, after: string | undefined): void {
    this.transaction(() => {
      if (this.recordAssignmentDecision(threadId))
        this.bind(threadId, botId, { startedFromBot: true, place: { after } });
    });
  }

  // Binds a thread created by startThread the first time it is seen.
  claimPendingStart(threadId: string, token: string, sourceThreadId: string | null): string | null {
    return this.transaction(() => {
      const pending = this.db
        .prepare<[string, string], { bot_id: string; beside: string }>(
          "SELECT bot_id, beside FROM pending_starts WHERE owner_id = ? AND token = ?",
        )
        .get(this.owner, token);
      if (!pending || !this.row(pending.bot_id)) return null;
      this.dropPendingStart(token);
      if (this.botOfThread(threadId) === null) {
        const beside = JSON.parse(pending.beside) as string[];
        if (sourceThreadId !== null && this.botOfThread(sourceThreadId) === pending.bot_id) {
          this.bindContinuation(threadId, sourceThreadId, beside, true);
        } else {
          this.bindNewConversation(threadId, pending.bot_id, beside[0]);
        }
      }
      return this.botOfThread(threadId);
    });
  }

  transaction<T>(fn: () => T): T {
    const outermost = !this.db.inTransaction;
    try {
      const result = this.db.transaction(fn)();
      if (outermost) this.tell();
      return result;
    } finally {
      if (outermost) this.stale.clear();
    }
  }

  get database(): Database.Database {
    return this.db;
  }
}

// Evenly between two positions, or beyond the one there is; null when there are
// not enough numbers between them.
function positionsBetween(low: number | null, high: number | null, count: number): number[] | null {
  const from = low ?? (high === null ? 0 : high - count - 1);
  const to = high ?? from + count + 1;
  const positions = Array.from(
    { length: count },
    (_, index) => from + ((to - from) * (index + 1)) / (count + 1),
  );
  const all = [from, ...positions, to];
  return all.every((position, index) => index === 0 || all[index - 1]! < position)
    ? positions
    : null;
}

function requireSameSet(given: readonly string[], actual: readonly string[]): void {
  const wanted = new Set(actual);
  if (
    given.length !== wanted.size ||
    new Set(given).size !== given.length ||
    !given.every((id) => wanted.has(id))
  ) {
    throw new BotsError("invalid", "Pass the complete current list in its new order");
  }
}
