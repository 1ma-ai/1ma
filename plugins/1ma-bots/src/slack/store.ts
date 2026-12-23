import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { keepChatInput } from "../chat/ledger.js";
import type { PromptChoice } from "../chat/prompts.js";

// Slack keeps its own copies of what Telegram keeps; the tokens and the
// app's secret are the plugin's alone: no task or agent gets them.
// A workspace's configuration token pair, from the token the owner pasted:
// each use rotates it, and the new pair is kept before the old one is used.
export const SLACK_TABLES = `
  CREATE TABLE slack_workspaces (
    team_id TEXT PRIMARY KEY,
    config_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    grant_user TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER NOT NULL
  );
  CREATE TABLE slack_apps (
    bot_id TEXT PRIMARY KEY,
    slk_id TEXT NOT NULL UNIQUE,
    team_id TEXT NOT NULL,
    app_name TEXT NOT NULL,
    state TEXT NOT NULL,
    app_id TEXT UNIQUE,
    client_id TEXT,
    client_secret TEXT,
    app_token TEXT,
    authorize_url TEXT,
    expected_user TEXT NOT NULL,
    install_state TEXT,
    install_expires_at INTEGER,
    install_generation INTEGER NOT NULL DEFAULT 0,
    oauth_failure TEXT,
    team_name TEXT NOT NULL DEFAULT '',
    bot_token TEXT,
    bot_user_id TEXT,
    owner_user TEXT,
    owner_name TEXT,
    owner_language TEXT,
    manifest_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    installed_at INTEGER
  );
  CREATE TABLE slack_conversations (
    key TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    last_message_at INTEGER NOT NULL
  );
  CREATE INDEX slack_conversations_thread ON slack_conversations (thread_id);
  CREATE INDEX slack_conversations_bot ON slack_conversations (bot_id);
  CREATE TABLE slack_inputs (
    bot_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    conversation_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    delivered INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_id, hash)
  );
  CREATE INDEX slack_inputs_created ON slack_inputs (created_at);
  CREATE TABLE slack_events (
    bot_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    type TEXT NOT NULL,
    payload TEXT,
    received_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, event_key)
  );
  CREATE INDEX slack_events_received ON slack_events (bot_id, received_at);
  CREATE TABLE slack_working (
    bot_id TEXT NOT NULL,
    hash TEXT NOT NULL,
    channel TEXT NOT NULL,
    ts TEXT NOT NULL,
    PRIMARY KEY (bot_id, hash)
  );
  CREATE TABLE slack_marks (
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX slack_marks_key ON slack_marks (bot_id, key, at);
`;

// A request a task waits on, posted to Slack (step 2): its buttons answer it,
// or it points to 1ma, until it is closed. The message's blocks are kept
// without their buttons, so closing it keeps what it said.
export const SLACK_PROMPT_TABLE = `
  CREATE TABLE slack_prompts (
    id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    interaction_id TEXT NOT NULL,
    channel TEXT NOT NULL,
    ts TEXT,
    text TEXT NOT NULL,
    blocks TEXT NOT NULL,
    choices TEXT NOT NULL,
    closed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (thread_id, interaction_id)
  );
  CREATE INDEX slack_prompts_bot ON slack_prompts (bot_id);
`;

// People the owner let talk to the bot (step 3), and the requests of people
// without access, which the owner allows or declines in their DM. A person's
// DM channel is known once they write or ask.
export const SLACK_PEOPLE_TABLES = `
  CREATE TABLE slack_people (
    bot_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    handle TEXT NOT NULL,
    language TEXT NOT NULL,
    kind TEXT NOT NULL,
    channel TEXT,
    added_at INTEGER NOT NULL,
    PRIMARY KEY (bot_id, user_id)
  );
  CREATE TABLE slack_access_requests (
    bot_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    id TEXT NOT NULL UNIQUE,
    owner_user TEXT NOT NULL,
    name TEXT NOT NULL,
    handle TEXT NOT NULL,
    language TEXT NOT NULL,
    kind TEXT NOT NULL,
    channel TEXT NOT NULL,
    owner_channel TEXT,
    owner_ts TEXT,
    owner_text TEXT,
    owner_blocks TEXT,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    PRIMARY KEY (bot_id, user_id)
  );
`;

// Channels (step 4): a thread is a conversation of its own, answered in the
// thread, in the language of whoever wrote to it last. A thread the bot left
// stays quiet until someone with access mentions it again. Which threads the
// bot is in is kept apart from their tasks: a deleted or moved task leaves the
// bot in the thread, and the next reply starts a new task.
export const SLACK_CHANNEL_TABLES = `
  ALTER TABLE slack_conversations ADD COLUMN thread_ts TEXT;
  ALTER TABLE slack_conversations ADD COLUMN language TEXT;
  CREATE TABLE slack_threads (
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    muted INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (bot_id, key)
  );
`;

// Who wrote each message given to a task, so what the task sends from that
// turn goes only where they may see it (files, step 2 of the chat plan).
export const SLACK_INPUT_REQUESTER = "ALTER TABLE slack_inputs ADD COLUMN requester TEXT;";

// The owner, or a person with access. Unknown (null) for older rows.
export type InputRequester = { owner: true } | { userId: string };

export const SLACK_BOT_TABLES = [
  "slack_apps",
  "slack_conversations",
  "slack_inputs",
  "slack_events",
  "slack_working",
  "slack_marks",
  "slack_prompts",
  "slack_people",
  "slack_access_requests",
  "slack_threads",
] as const;

// A request stays open this long, and a decline holds this long after it.
export const ACCESS_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

// member: a full member of the app's workspace; guest: a single- or
// multi-channel guest; external: someone of another organisation.
export type PersonKind = "member" | "guest" | "external";

export interface SlackPerson {
  userId: string;
  name: string;
  handle: string;
  language: string;
  kind: PersonKind;
}

interface PersonRow {
  user_id: string;
  name: string;
  handle: string;
  language: string;
  kind: PersonKind;
  channel: string | null;
}

const personOf = (row: PersonRow): SlackPerson & { channel: string | null } => ({
  userId: row.user_id,
  name: row.name,
  handle: row.handle,
  language: row.language,
  kind: row.kind,
  channel: row.channel,
});

// A person with access since `since`: removed and added again, they are
// another grant, and nothing begun under the earlier one goes on.
export interface Granted extends SlackPerson {
  channel: string | null;
  since: number;
}

interface GrantRow extends PersonRow {
  added_at: number;
}

const grantOf = (row: GrantRow): Granted => ({ ...personOf(row), since: row.added_at });

export interface AccessRequest extends SlackPerson {
  id: string;
  botId: string;
  ownerUser: string;
  channel: string;
  ownerChannel: string | null;
  ownerTs: string | null;
  ownerText: string | null;
  ownerBlocks: unknown[] | null;
  state: "open" | "declined";
  createdAt: number;
  decidedAt: number | null;
}

interface AccessRow extends PersonRow {
  bot_id: string;
  id: string;
  owner_user: string;
  channel: string;
  owner_channel: string | null;
  owner_ts: string | null;
  owner_text: string | null;
  owner_blocks: string | null;
  state: "open" | "declined";
  created_at: number;
  decided_at: number | null;
}

const accessOf = (row: AccessRow | undefined): AccessRequest | null =>
  row === undefined
    ? null
    : {
        ...personOf(row),
        id: row.id,
        botId: row.bot_id,
        ownerUser: row.owner_user,
        channel: row.channel,
        ownerChannel: row.owner_channel,
        ownerTs: row.owner_ts,
        ownerText: row.owner_text,
        ownerBlocks: row.owner_blocks === null ? null : (JSON.parse(row.owner_blocks) as unknown[]),
        state: row.state,
        createdAt: row.created_at,
        decidedAt: row.decided_at,
      };

// What a person's earlier request means for a new one: a fresh decline holds
// it off, an open one is the request (still to reach the owner, or waiting on
// them), and anything older is replaced. As in Telegram.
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
  return request.ownerTs === null ? "undelivered" : "delivered";
};

export const INPUTS_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
// Handled deliveries are kept a day without their payload, so a resend is known.
export const EVENTS_KEPT_MS = 24 * 60 * 60 * 1000;
export const MANIFEST_REVISION = 1;

// created: the app exists and waits for the owner's Allow; uncertain: Slack
// may have made an app nobody heard back about.
export type AppState = "created" | "uncertain" | "installed" | "token_revoked";
export type OauthFailure = "other_user" | "not_member";

export interface Workspace {
  teamId: string;
  configToken: string;
  refreshToken: string;
  grantUser: string;
  expiresAt: number;
}

export interface SlackPrompt {
  id: string;
  botId: string;
  threadId: string;
  interactionId: string;
  channel: string;
  ts: string | null;
  text: string;
  blocks: unknown[];
  choices: PromptChoice[];
  closed: boolean;
}

interface PromptRow {
  id: string;
  bot_id: string;
  thread_id: string;
  interaction_id: string;
  channel: string;
  ts: string | null;
  text: string;
  blocks: string;
  choices: string;
  closed: number;
}

const promptOfRow = (row: PromptRow): SlackPrompt => ({
  id: row.id,
  botId: row.bot_id,
  threadId: row.thread_id,
  interactionId: row.interaction_id,
  channel: row.channel,
  ts: row.ts,
  text: row.text,
  blocks: JSON.parse(row.blocks) as unknown[],
  choices: JSON.parse(row.choices) as PromptChoice[],
  closed: row.closed === 1,
});

export interface SlackApp {
  botId: string;
  slkId: string;
  teamId: string;
  teamName: string;
  appName: string;
  state: AppState;
  // Which install link this is: each new one counts up.
  installGeneration: number;
  appId: string | null;
  clientId: string | null;
  clientSecret: string | null;
  appToken: string | null;
  authorizeUrl: string | null;
  expectedUser: string;
  installExpiresAt: number | null;
  oauthFailure: OauthFailure | null;
  botToken: string | null;
  botUserId: string | null;
  owner: { userId: string; name: string; language: string } | null;
  manifestRevision: number;
  createdAt: number;
}

interface AppRow {
  bot_id: string;
  slk_id: string;
  team_id: string;
  team_name: string;
  app_name: string;
  state: AppState;
  install_generation: number;
  app_id: string | null;
  client_id: string | null;
  client_secret: string | null;
  app_token: string | null;
  authorize_url: string | null;
  expected_user: string;
  install_expires_at: number | null;
  oauth_failure: OauthFailure | null;
  bot_token: string | null;
  bot_user_id: string | null;
  owner_user: string | null;
  owner_name: string | null;
  owner_language: string | null;
  manifest_revision: number;
  created_at: number;
}

const appOf = (row: AppRow | undefined): SlackApp | null =>
  row === undefined
    ? null
    : {
        botId: row.bot_id,
        slkId: row.slk_id,
        teamId: row.team_id,
        teamName: row.team_name,
        appName: row.app_name,
        state: row.state,
        installGeneration: row.install_generation,
        appId: row.app_id,
        clientId: row.client_id,
        clientSecret: row.client_secret,
        appToken: row.app_token,
        authorizeUrl: row.authorize_url,
        expectedUser: row.expected_user,
        installExpiresAt: row.install_expires_at,
        oauthFailure: row.oauth_failure,
        botToken: row.bot_token,
        botUserId: row.bot_user_id,
        owner:
          row.owner_user === null
            ? null
            : {
                userId: row.owner_user,
                name: row.owner_name ?? "",
                language: row.owner_language ?? "",
              },
        manifestRevision: row.manifest_revision,
        createdAt: row.created_at,
      };

export interface Conversation {
  key: string;
  botId: string;
  channel: string;
  threadId: string;
  // The root of a channel thread; null for a DM.
  threadTs: string | null;
  // The Slack locale of the last writer; null for a row of before step 4.
  language: string | null;
}

interface ConversationRow {
  key: string;
  bot_id: string;
  channel: string;
  thread_id: string;
  thread_ts: string | null;
  language: string | null;
}

const conversationOf = (row: ConversationRow): Conversation => ({
  key: row.key,
  botId: row.bot_id,
  channel: row.channel,
  threadId: row.thread_id,
  threadTs: row.thread_ts,
  language: row.language,
});

// A DM is one conversation, and so is a channel thread (Orca); keys are made
// of Slack ids alone.
export const dmKey = (botId: string, teamId: string, channel: string) =>
  `${botId}:${teamId}:${channel}:dm`;
export const isDmKey = (key: string) => key.endsWith(":dm");
export const threadKey = (botId: string, teamId: string, channel: string, rootTs: string) =>
  `${botId}:${teamId}:${channel}:thread:${rootTs}`;

// The install link's state is kept hashed: the database alone does not open it.
export const stateHash = (state: string) => createHash("sha256").update(state).digest("hex");

export class SlackStore {
  constructor(private readonly db: Database.Database) {}

  workspace(teamId: string): Workspace | null {
    const row = this.db
      .prepare<
        [string],
        {
          team_id: string;
          config_token: string;
          refresh_token: string;
          grant_user: string;
          expires_at: number;
        }
      >("SELECT * FROM slack_workspaces WHERE team_id = ?")
      .get(teamId);
    return row === undefined
      ? null
      : {
          teamId: row.team_id,
          configToken: row.config_token,
          refreshToken: row.refresh_token,
          grantUser: row.grant_user,
          expiresAt: row.expires_at,
        };
  }

  workspaces(): string[] {
    return this.db
      .prepare<[], { team_id: string }>("SELECT team_id FROM slack_workspaces ORDER BY rotated_at")
      .all()
      .map((row) => row.team_id);
  }

  // A new pair replaces the one it was rotated from; another account's grant
  // for the workspace replaces the whole row.
  keepWorkspace(workspace: Workspace, at: number): void {
    this.db
      .prepare(
        `INSERT INTO slack_workspaces (team_id, config_token, refresh_token, grant_user, expires_at, rotated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (team_id) DO UPDATE SET config_token = excluded.config_token,
           refresh_token = excluded.refresh_token, grant_user = excluded.grant_user,
           expires_at = excluded.expires_at, rotated_at = excluded.rotated_at`,
      )
      .run(
        workspace.teamId,
        workspace.configToken,
        workspace.refreshToken,
        workspace.grantUser,
        workspace.expiresAt,
        at,
      );
  }

  forgetWorkspace(teamId: string): boolean {
    return (
      this.db.prepare("DELETE FROM slack_workspaces WHERE team_id = ?").run(teamId).changes === 1
    );
  }

  app(botId: string): SlackApp | null {
    return appOf(
      this.db.prepare<[string], AppRow>("SELECT * FROM slack_apps WHERE bot_id = ?").get(botId),
    );
  }

  appBySlkId(slkId: string): SlackApp | null {
    return appOf(
      this.db.prepare<[string], AppRow>("SELECT * FROM slack_apps WHERE slk_id = ?").get(slkId),
    );
  }

  installed(): SlackApp[] {
    return this.db
      .prepare<[], AppRow>("SELECT * FROM slack_apps WHERE state = 'installed'")
      .all()
      .map((row) => appOf(row)!);
  }

  // Before apps.manifest.create is sent: should the answer be lost, the row
  // says an app may exist in Slack.
  beginApp(args: {
    botId: string;
    slkId: string;
    teamId: string;
    appName: string;
    expectedUser: string;
    at: number;
  }): void {
    this.db
      .prepare(
        `INSERT INTO slack_apps (bot_id, slk_id, team_id, app_name, state, expected_user, manifest_revision, created_at)
         VALUES (?, ?, ?, ?, 'uncertain', ?, ?, ?)`,
      )
      .run(
        args.botId,
        args.slkId,
        args.teamId,
        args.appName,
        args.expectedUser,
        MANIFEST_REVISION,
        args.at,
      );
  }

  // Slack said no to making the app: nothing of it exists.
  dropUncertain(botId: string): void {
    this.db.prepare("DELETE FROM slack_apps WHERE bot_id = ? AND state = 'uncertain'").run(botId);
  }

  created(
    botId: string,
    app: {
      appId: string;
      clientId: string;
      clientSecret: string;
      appToken: string;
      authorizeUrl: string;
    },
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE slack_apps SET state = 'created', app_id = ?, client_id = ?, client_secret = ?,
             app_token = ?, authorize_url = ? WHERE bot_id = ? AND state = 'uncertain'`,
        )
        .run(app.appId, app.clientId, app.clientSecret, app.appToken, app.authorizeUrl, botId)
        .changes === 1
    );
  }

  // A new install link: the older one stops working, and a newer grant's
  // account is the one that must approve it.
  newInstall(botId: string, state: string, expiresAt: number, expectedUser: string): boolean {
    return (
      this.db
        .prepare(
          `UPDATE slack_apps SET install_state = ?, install_expires_at = ?, expected_user = ?,
             oauth_failure = NULL, install_generation = install_generation + 1
           WHERE bot_id = ? AND state = 'created'`,
        )
        .run(stateHash(state), expiresAt, expectedUser, botId).changes === 1
    );
  }

  // The link's state is used once, whatever comes of it; false when it is not
  // the app's current one or has expired.
  takeInstall(slkId: string, state: string, now: number): SlackApp | null {
    const row = this.db
      .prepare<[string, string, number], AppRow>(
        `UPDATE slack_apps SET install_state = NULL, install_expires_at = NULL
         WHERE slk_id = ? AND state = 'created' AND install_state = ? AND install_expires_at > ?
         RETURNING *`,
      )
      .get(slkId, stateHash(state), now);
    return appOf(row);
  }

  // Both count only for the link that was taken: the same app, with no newer
  // link given meanwhile. A newer link keeps its own, whoever it is for.
  oauthFailed(taken: SlackApp, failure: OauthFailure): void {
    this.db
      .prepare(
        `UPDATE slack_apps SET oauth_failure = ? WHERE bot_id = ? AND state = 'created'
           AND app_id = ? AND install_generation = ?`,
      )
      .run(failure, taken.botId, taken.appId, taken.installGeneration);
  }

  // Only the app's first Allow by the expected account counts.
  install(
    taken: SlackApp,
    args: {
      botToken: string;
      botUserId: string;
      teamName: string;
      owner: { userId: string; name: string; language: string };
      at: number;
    },
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE slack_apps SET state = 'installed', bot_token = ?, bot_user_id = ?, team_name = ?,
             owner_user = ?, owner_name = ?, owner_language = ?, installed_at = ?, oauth_failure = NULL
           WHERE bot_id = ? AND state = 'created' AND owner_user IS NULL
             AND app_id = ? AND install_generation = ?`,
        )
        .run(
          args.botToken,
          args.botUserId,
          args.teamName,
          args.owner.userId,
          args.owner.name,
          args.owner.language,
          args.at,
          taken.botId,
          taken.appId,
          taken.installGeneration,
        ).changes === 1
    );
  }

  noteOwner(botId: string, name: string, language: string): void {
    this.db
      .prepare("UPDATE slack_apps SET owner_name = ?, owner_language = ? WHERE bot_id = ?")
      .run(name, language, botId);
  }

  // Only while the app still has this bot token: a new install keeps its state.
  revoked(botId: string, botToken: string): boolean {
    return (
      this.db
        .prepare(
          "UPDATE slack_apps SET state = 'token_revoked' WHERE bot_id = ? AND bot_token = ? AND state = 'installed'",
        )
        .run(botId, botToken).changes === 1
    );
  }

  forget(botId: string): void {
    this.db.transaction(() => {
      for (const table of SLACK_BOT_TABLES)
        this.db.prepare(`DELETE FROM ${table} WHERE bot_id = ?`).run(botId);
    })();
  }

  // A delivery is kept before Slack hears it arrived; one Slack sent again is
  // kept once. Only while the app that heard it is still installed: a bot
  // removed meanwhile keeps nothing.
  keepEvent(
    botId: string,
    appId: string,
    eventKey: string,
    type: string,
    payload: string,
    at: number,
  ): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO slack_events (bot_id, event_key, type, payload, received_at)
           SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps
             WHERE bot_id = ? AND app_id = ? AND state = 'installed')`,
        )
        .run(botId, eventKey, type, payload, at, botId, appId).changes === 1
    );
  }

  nextEvent(
    botId: string,
  ): { eventKey: string; type: string; payload: string; receivedAt: number } | null {
    const row = this.db
      .prepare<[string], { event_key: string; type: string; payload: string; received_at: number }>(
        `SELECT event_key, type, payload, received_at FROM slack_events
         WHERE bot_id = ? AND payload IS NOT NULL ORDER BY received_at, rowid LIMIT 1`,
      )
      .get(botId);
    return row === undefined
      ? null
      : {
          eventKey: row.event_key,
          type: row.type,
          payload: row.payload,
          receivedAt: row.received_at,
        };
  }

  // The kept message event of a message: its channel type and its files as Slack sent them.
  pairedMessage(
    botId: string,
    channel: string,
    ts: string,
  ): { channelType: string; files: unknown[] | null } | null {
    const row = this.db
      .prepare<[string, string, string], { type: unknown; files: unknown }>(
        `SELECT json_extract(payload, '$.event.channel_type') AS type,
                json_extract(payload, '$.event.files') AS files FROM slack_events
         WHERE bot_id = ? AND type = 'message' AND payload IS NOT NULL
           AND json_extract(payload, '$.event.channel') = ?
           AND json_extract(payload, '$.event.ts') = ?
           AND json_extract(payload, '$.event.channel_type') IS NOT NULL
         LIMIT 1`,
      )
      .get(botId, channel, ts);
    if (typeof row?.type !== "string") return null;
    const files: unknown = typeof row.files === "string" ? JSON.parse(row.files) : null;
    return { channelType: row.type, files: Array.isArray(files) ? files : null };
  }

  // The files of the kept, not yet handled mention event of that message.
  pairedMentionFiles(botId: string, channel: string, ts: string): unknown[] | null {
    const row = this.db
      .prepare<[string, string, string], { files: unknown }>(
        `SELECT json_extract(payload, '$.event.files') AS files FROM slack_events
         WHERE bot_id = ? AND type = 'app_mention' AND payload IS NOT NULL
           AND json_extract(payload, '$.event.channel') = ?
           AND json_extract(payload, '$.event.ts') = ?
           AND json_extract(payload, '$.event.files') IS NOT NULL
         LIMIT 1`,
      )
      .get(botId, channel, ts);
    const files: unknown = typeof row?.files === "string" ? JSON.parse(row.files) : null;
    return Array.isArray(files) ? files : null;
  }

  eventHandled(botId: string, eventKey: string, at: number): void {
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE slack_events SET payload = NULL WHERE bot_id = ? AND event_key = ?")
        .run(botId, eventKey);
      this.db
        .prepare("DELETE FROM slack_events WHERE payload IS NULL AND received_at < ?")
        .run(at - EVENTS_KEPT_MS);
    })();
  }

  conversation(key: string): Conversation | null {
    const row = this.db
      .prepare<[string], ConversationRow>(
        `SELECT key, bot_id, channel, thread_id, thread_ts, language FROM slack_conversations
         WHERE key = ?`,
      )
      .get(key);
    return row === undefined ? null : conversationOf(row);
  }

  conversationOfThread(threadId: string, botId: string): Conversation | null {
    const row = this.db
      .prepare<[string, string], ConversationRow>(
        `SELECT key, bot_id, channel, thread_id, thread_ts, language FROM slack_conversations
         WHERE thread_id = ? AND bot_id = ? ORDER BY last_message_at DESC LIMIT 1`,
      )
      .get(threadId, botId);
    return row === undefined ? null : conversationOf(row);
  }

  // Rows written after a wait on 1ma or Slack: none for a bot whose app went meanwhile.
  link(conversation: Conversation, at: number): void {
    this.db
      .prepare(
        `INSERT INTO slack_conversations
           (key, bot_id, channel, thread_id, thread_ts, language, last_message_at)
         SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps WHERE bot_id = ?)
         ON CONFLICT (key) DO UPDATE SET thread_id = excluded.thread_id,
           language = excluded.language, last_message_at = excluded.last_message_at`,
      )
      .run(
        conversation.key,
        conversation.botId,
        conversation.channel,
        conversation.threadId,
        conversation.threadTs,
        conversation.language,
        at,
        conversation.botId,
      );
  }

  // Only while the conversation still goes to that task: an unlink meanwhile stays.
  touch(key: string, threadId: string, at: number, language: string): void {
    this.db
      .prepare(
        `UPDATE slack_conversations SET last_message_at = ?, language = ?
         WHERE key = ? AND thread_id = ?`,
      )
      .run(at, language, key, threadId);
  }

  unlink(key: string): void {
    this.db.prepare("DELETE FROM slack_conversations WHERE key = ?").run(key);
  }

  // The task's open requests go with it, returned so their messages close.
  unlinkThread(threadId: string): SlackPrompt[] {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM slack_conversations WHERE thread_id = ?").run(threadId);
      return this.db
        .prepare<[string], PromptRow>("DELETE FROM slack_prompts WHERE thread_id = ? RETURNING *")
        .all(threadId)
        .filter((row) => row.closed === 0)
        .map(promptOfRow);
    })();
  }

  // Only the first time a request is seen, and only for an app still kept:
  // false when it already went or the bot was removed meanwhile.
  addPrompt(prompt: Omit<SlackPrompt, "ts" | "closed">, at: number): boolean {
    return (
      this.db
        .prepare(
          `INSERT OR IGNORE INTO slack_prompts
             (id, bot_id, thread_id, interaction_id, channel, text, blocks, choices, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps WHERE bot_id = ?)`,
        )
        .run(
          prompt.id,
          prompt.botId,
          prompt.threadId,
          prompt.interactionId,
          prompt.channel,
          prompt.text,
          JSON.stringify(prompt.blocks),
          JSON.stringify(prompt.choices),
          at,
          prompt.botId,
        ).changes === 1
    );
  }

  // Where Slack put the message: a request posted to a person lands in their DM.
  // False when the request was closed or forgotten while it was being posted.
  setPromptMessage(id: string, channel: string, ts: string): boolean {
    const row = this.db
      .prepare<[string, string, string], { closed: number }>(
        "UPDATE slack_prompts SET channel = ?, ts = ? WHERE id = ? RETURNING closed",
      )
      .get(channel, ts, id);
    return row?.closed === 0;
  }

  removePrompt(id: string): void {
    this.db.prepare("DELETE FROM slack_prompts WHERE id = ?").run(id);
  }

  prompt(id: string): SlackPrompt | null {
    const row = this.db
      .prepare<[string], PromptRow>("SELECT * FROM slack_prompts WHERE id = ?")
      .get(id);
    return row === undefined ? null : promptOfRow(row);
  }

  openPrompts(threadId: string): SlackPrompt[] {
    return this.db
      .prepare<[string], PromptRow>(
        "SELECT * FROM slack_prompts WHERE thread_id = ? AND closed = 0 ORDER BY created_at",
      )
      .all(threadId)
      .map(promptOfRow);
  }

  // Only one closing counts: a button press and the task's end may race.
  closePrompt(id: string): boolean {
    return (
      this.db.prepare("UPDATE slack_prompts SET closed = 1 WHERE id = ? AND closed = 0").run(id)
        .changes === 1
    );
  }

  reopenPrompt(id: string): void {
    this.db.prepare("UPDATE slack_prompts SET closed = 0 WHERE id = ?").run(id);
  }

  // Only while the app is installed for this owner: a bot disconnected
  // meanwhile keeps no one. Added again: the name Slack tells now, the DM
  // kept. Their request, open or declined, ends with it.
  addPerson(botId: string, ownerUser: string, person: SlackPerson, at: number): boolean {
    return this.db.transaction(() => {
      const added =
        this.db
          .prepare(
            `INSERT INTO slack_people (bot_id, user_id, name, handle, language, kind, added_at)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (
               SELECT 1 FROM slack_apps WHERE bot_id = ? AND owner_user = ? AND state = 'installed'
             ) AND ? != ?
             ON CONFLICT (bot_id, user_id) DO UPDATE SET
               name = excluded.name, handle = excluded.handle, language = excluded.language,
               kind = excluded.kind`,
          )
          .run(
            botId,
            person.userId,
            person.name,
            person.handle,
            person.language,
            person.kind,
            at,
            botId,
            ownerUser,
            person.userId,
            ownerUser,
          ).changes === 1;
      if (added) this.dropAccess(botId, person.userId);
      return added;
    })();
  }

  person(botId: string, userId: string): Granted | null {
    const row = this.db
      .prepare<[string, string], GrantRow>(
        "SELECT * FROM slack_people WHERE bot_id = ? AND user_id = ?",
      )
      .get(botId, userId);
    return row === undefined ? null : grantOf(row);
  }

  // Whether this grant of the person still stands.
  granted(botId: string, person: Pick<Granted, "userId" | "since">): boolean {
    return this.person(botId, person.userId)?.since === person.since;
  }

  // A page of the people, in the order they were added, and how many there are.
  people(botId: string, offset = 0, limit = -1): { people: Granted[]; total: number } {
    const people = this.db
      .prepare<[string, number, number], GrantRow>(
        "SELECT * FROM slack_people WHERE bot_id = ? ORDER BY added_at, user_id LIMIT ? OFFSET ?",
      )
      .all(botId, limit, offset)
      .map(grantOf);
    const { n } = this.db
      .prepare<[string], { n: number }>("SELECT count(*) AS n FROM slack_people WHERE bot_id = ?")
      .get(botId)!;
    return { people, total: n };
  }

  personByChannel(botId: string, channel: string): (Granted & { channel: string }) | null {
    const row = this.db
      .prepare<[string, string], GrantRow>(
        "SELECT * FROM slack_people WHERE bot_id = ? AND channel = ?",
      )
      .get(botId, channel);
    return row === undefined ? null : { ...grantOf(row), channel };
  }

  // The DM a person writes from: their conversation, ended when they go.
  notePersonChannel(botId: string, userId: string, channel: string): void {
    this.db
      .prepare(
        "UPDATE slack_people SET channel = ? WHERE bot_id = ? AND user_id = ? AND channel IS NOT ?",
      )
      .run(channel, botId, userId, channel);
  }

  // The person, the task their DM went to and the questions asked there:
  // nothing of theirs reaches the bot's tasks any more, also once they are
  // added again. The questions still open come back, to take their buttons off.
  removePerson(
    botId: string,
    teamId: string,
    userId: string,
  ): { person: SlackPerson; prompts: SlackPrompt[] } | null {
    return this.db.transaction(() => {
      const row = this.db
        .prepare<[string, string], PersonRow>(
          "DELETE FROM slack_people WHERE bot_id = ? AND user_id = ? RETURNING *",
        )
        .get(botId, userId);
      if (row === undefined) return null;
      this.dropAccess(botId, userId);
      if (row.channel === null) return { person: personOf(row), prompts: [] };
      this.unlink(dmKey(botId, teamId, row.channel));
      const prompts = this.db
        .prepare<[string, string], PromptRow>(
          "DELETE FROM slack_prompts WHERE bot_id = ? AND channel = ? RETURNING *",
        )
        .all(botId, row.channel)
        .filter((prompt) => prompt.closed === 0)
        .map(promptOfRow);
      return { person: personOf(row), prompts };
    })();
  }

  accessRequest(botId: string, userId: string): AccessRequest | null {
    return accessOf(
      this.db
        .prepare<[string, string], AccessRow>(
          "SELECT * FROM slack_access_requests WHERE bot_id = ? AND user_id = ?",
        )
        .get(botId, userId),
    );
  }

  // A new request, only while the app is installed for this owner, the person
  // is not let write, and their earlier request may be replaced (see
  // accessHold): two presses at once make one request, and no old button gets
  // around a decline.
  requestAccess(args: {
    id: string;
    botId: string;
    ownerUser: string;
    person: SlackPerson;
    channel: string;
    at: number;
  }): boolean {
    const { id, botId, ownerUser, person, channel, at } = args;
    const before = at - ACCESS_KEPT_MS;
    return (
      this.db
        .prepare(
          `INSERT INTO slack_access_requests
             (bot_id, user_id, id, owner_user, name, handle, language, kind, channel, state, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?
           WHERE EXISTS (
               SELECT 1 FROM slack_apps WHERE bot_id = ? AND owner_user = ? AND state = 'installed'
             )
             AND NOT EXISTS (SELECT 1 FROM slack_people WHERE bot_id = ? AND user_id = ?)
           ON CONFLICT (bot_id, user_id) DO UPDATE SET
             id = excluded.id, owner_user = excluded.owner_user, name = excluded.name,
             handle = excluded.handle, language = excluded.language, kind = excluded.kind,
             channel = excluded.channel, owner_channel = NULL, owner_ts = NULL, owner_text = NULL,
             owner_blocks = NULL, state = 'open', created_at = excluded.created_at, decided_at = NULL
           WHERE (state = 'open' AND created_at <= ?) OR (state = 'declined' AND decided_at <= ?)`,
        )
        .run(
          botId,
          person.userId,
          id,
          ownerUser,
          person.name,
          person.handle,
          person.language,
          person.kind,
          channel,
          at,
          botId,
          ownerUser,
          botId,
          person.userId,
          before,
          before,
        ).changes === 1
    );
  }

  // The owner's message went: from now on only it answers the request.
  deliveredAccess(
    id: string,
    message: { channel: string; ts: string; text: string; blocks: unknown[] },
  ): boolean {
    return (
      this.db
        .prepare(
          `UPDATE slack_access_requests
             SET owner_channel = ?, owner_ts = ?, owner_text = ?, owner_blocks = ?
           WHERE id = ? AND state = 'open' AND owner_ts IS NULL`,
        )
        .run(message.channel, message.ts, message.text, JSON.stringify(message.blocks), id)
        .changes === 1
    );
  }

  // A request whose owner message Slack refused goes; the person may ask again.
  dropUnsent(botId: string, userId: string): void {
    this.db
      .prepare(
        "DELETE FROM slack_access_requests WHERE bot_id = ? AND user_id = ? AND owner_ts IS NULL",
      )
      .run(botId, userId);
  }

  // Allowed from the owner message of an open request made under this owner:
  // the person is added as the owner adds them, which ends the request.
  grantAccess(
    botId: string,
    id: string,
    ownerUser: string,
    message: { channel: string; ts: string },
    at: number,
  ): AccessRequest | null {
    return this.db.transaction(() => {
      const request = accessOf(
        this.db
          .prepare<[string, string, string, string, string, number], AccessRow>(
            `SELECT * FROM slack_access_requests WHERE bot_id = ? AND id = ? AND state = 'open'
             AND owner_user = ? AND owner_channel = ? AND owner_ts = ? AND created_at > ?`,
          )
          .get(botId, id, ownerUser, message.channel, message.ts, at - ACCESS_KEPT_MS),
      );
      if (request === null) return null;
      if (!this.addPerson(botId, ownerUser, request, at)) return null;
      this.notePersonChannel(botId, request.userId, request.channel);
      return request;
    })();
  }

  declineAccess(
    botId: string,
    id: string,
    ownerUser: string,
    message: { channel: string; ts: string },
    at: number,
  ): AccessRequest | null {
    return accessOf(
      this.db
        .prepare<[number, string, string, string, string, string, number], AccessRow>(
          `UPDATE slack_access_requests SET state = 'declined', decided_at = ?
           WHERE bot_id = ? AND id = ? AND state = 'open' AND owner_user = ?
           AND owner_channel = ? AND owner_ts = ? AND created_at > ? RETURNING *`,
        )
        .get(at, botId, id, ownerUser, message.channel, message.ts, at - ACCESS_KEPT_MS),
    );
  }

  private dropAccess(botId: string, userId: string): void {
    this.db
      .prepare("DELETE FROM slack_access_requests WHERE bot_id = ? AND user_id = ?")
      .run(botId, userId);
  }

  // A thread the bot is in and has not left.
  following(botId: string, key: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM slack_threads WHERE bot_id = ? AND key = ? AND muted = 0")
        .get(botId, key) !== undefined
    );
  }

  follow(botId: string, key: string): void {
    this.setMuted(botId, key, 0);
  }

  mute(botId: string, key: string): void {
    this.setMuted(botId, key, 1);
  }

  private setMuted(botId: string, key: string, muted: 0 | 1): void {
    this.db
      .prepare(
        `INSERT INTO slack_threads (bot_id, key, muted)
         SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps WHERE bot_id = ?)
         ON CONFLICT (bot_id, key) DO UPDATE SET muted = excluded.muted`,
      )
      .run(botId, key, muted, botId);
  }

  // A message the task works on, by its input, marked 👀 in Slack until the
  // turn that took it is answered.
  working(botId: string, hash: string, channel: string, ts: string): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO slack_working (bot_id, hash, channel, ts)
         SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps WHERE bot_id = ?)`,
      )
      .run(botId, hash, channel, ts, botId);
  }

  takeWorking(botId: string, hashes: readonly string[]): { channel: string; ts: string }[] {
    const take = this.db.prepare<[string, string], { channel: string; ts: string }>(
      "DELETE FROM slack_working WHERE bot_id = ? AND hash = ? RETURNING channel, ts",
    );
    return this.db.transaction(() => hashes.flatMap((hash) => take.all(botId, hash)))();
  }

  marks(botId: string, key: string, since: number): number {
    return this.db
      .prepare<[string, string, number], { n: number }>(
        "SELECT count(*) AS n FROM slack_marks WHERE bot_id = ? AND key = ? AND at > ?",
      )
      .get(botId, key, since)!.n;
  }

  // Marks at or before `forgottenBefore` are no longer counted by anyone.
  // None for a bot whose app went meanwhile: a key may hold a Slack user id.
  mark(botId: string, key: string, at: number, forgottenBefore: number): void {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM slack_marks WHERE bot_id = ? AND at <= ?")
        .run(botId, forgottenBefore);
      this.db
        .prepare(
          `INSERT INTO slack_marks (bot_id, key, at)
           SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps WHERE bot_id = ?)`,
        )
        .run(botId, key, at, botId);
    })();
  }

  // Kept before the text goes to the task, so its answer is known even when the
  // turn ends at once; marked delivered once the task has it.
  noteInput(
    hash: string,
    botId: string,
    key: string,
    at: number,
    ownWords: boolean,
    requester: InputRequester | null = null,
    // The thread of a direct chat it was written in.
    threadTs: string | null = null,
  ): void {
    this.db
      .prepare(
        `INSERT INTO slack_inputs (bot_id, hash, conversation_key, created_at, requester, thread_ts)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (bot_id, hash) DO UPDATE SET conversation_key = excluded.conversation_key,
           requester = excluded.requester, thread_ts = excluded.thread_ts`,
      )
      .run(botId, hash, key, at, requester === null ? null : JSON.stringify(requester), threadTs);
    this.db.prepare("DELETE FROM slack_inputs WHERE created_at < ?").run(at - INPUTS_KEPT_MS);
    keepChatInput(this.db, botId, hash, at, ownWords);
  }

  delivered(hash: string, botId: string): void {
    this.db
      .prepare("UPDATE slack_inputs SET delivered = 1 WHERE bot_id = ? AND hash = ?")
      .run(botId, hash);
  }

  wasDelivered(hash: string, botId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM slack_inputs WHERE bot_id = ? AND hash = ? AND delivered = 1")
        .get(botId, hash) !== undefined
    );
  }

  requesterOfInput(hash: string, botId: string): InputRequester | null {
    const row = this.db
      .prepare<[string, string], { requester: string | null }>(
        "SELECT requester FROM slack_inputs WHERE hash = ? AND bot_id = ?",
      )
      .get(hash, botId);
    return row?.requester == null ? null : (JSON.parse(row.requester) as InputRequester);
  }

  threadOfInput(hash: string, botId: string): string | null {
    return (
      this.db
        .prepare<[string, string], { thread_ts: string | null }>(
          "SELECT thread_ts FROM slack_inputs WHERE hash = ? AND bot_id = ?",
        )
        .get(hash, botId)?.thread_ts ?? null
    );
  }

  conversationOfInput(hash: string, botId: string): string | null {
    return (
      this.db
        .prepare<[string, string], { conversation_key: string }>(
          "SELECT conversation_key FROM slack_inputs WHERE hash = ? AND bot_id = ?",
        )
        .get(hash, botId)?.conversation_key ?? null
    );
  }
}
