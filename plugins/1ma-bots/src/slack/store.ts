import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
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

export const SLACK_BOT_TABLES = [
  "slack_apps",
  "slack_conversations",
  "slack_inputs",
  "slack_events",
  "slack_working",
  "slack_marks",
  "slack_prompts",
] as const;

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
}

// A DM is one conversation (Orca); keys are made of Slack ids alone.
export const dmKey = (botId: string, teamId: string, channel: string) =>
  `${botId}:${teamId}:${channel}:dm`;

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

  nextEvent(botId: string): { eventKey: string; type: string; payload: string } | null {
    const row = this.db
      .prepare<[string], { event_key: string; type: string; payload: string }>(
        `SELECT event_key, type, payload FROM slack_events
         WHERE bot_id = ? AND payload IS NOT NULL ORDER BY received_at, rowid LIMIT 1`,
      )
      .get(botId);
    return row === undefined
      ? null
      : { eventKey: row.event_key, type: row.type, payload: row.payload };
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
      .prepare<[string], { key: string; bot_id: string; channel: string; thread_id: string }>(
        "SELECT key, bot_id, channel, thread_id FROM slack_conversations WHERE key = ?",
      )
      .get(key);
    return row === undefined
      ? null
      : { key: row.key, botId: row.bot_id, channel: row.channel, threadId: row.thread_id };
  }

  conversationOfThread(threadId: string, botId: string): Conversation | null {
    const row = this.db
      .prepare<[string, string], { key: string; channel: string }>(
        `SELECT key, channel FROM slack_conversations WHERE thread_id = ? AND bot_id = ?
         ORDER BY last_message_at DESC LIMIT 1`,
      )
      .get(threadId, botId);
    return row === undefined ? null : { key: row.key, botId, channel: row.channel, threadId };
  }

  // Rows written after a wait on 1ma or Slack: none for a bot whose app went meanwhile.
  link(conversation: Conversation, at: number): void {
    this.db
      .prepare(
        `INSERT INTO slack_conversations (key, bot_id, channel, thread_id, last_message_at)
         SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM slack_apps WHERE bot_id = ?)
         ON CONFLICT (key) DO UPDATE SET thread_id = excluded.thread_id, last_message_at = excluded.last_message_at`,
      )
      .run(
        conversation.key,
        conversation.botId,
        conversation.channel,
        conversation.threadId,
        at,
        conversation.botId,
      );
  }

  // Only while the conversation still goes to that task: an unlink meanwhile stays.
  touch(key: string, threadId: string, at: number): void {
    this.db
      .prepare("UPDATE slack_conversations SET last_message_at = ? WHERE key = ? AND thread_id = ?")
      .run(at, key, threadId);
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
  mark(botId: string, key: string, at: number, forgottenBefore: number): void {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM slack_marks WHERE bot_id = ? AND at <= ?")
        .run(botId, forgottenBefore);
      this.db
        .prepare("INSERT INTO slack_marks (bot_id, key, at) VALUES (?, ?, ?)")
        .run(botId, key, at);
    })();
  }

  // Kept before the text goes to the task, so its answer is known even when the
  // turn ends at once; marked delivered once the task has it.
  noteInput(hash: string, botId: string, key: string, at: number): void {
    this.db
      .prepare(
        `INSERT INTO slack_inputs (bot_id, hash, conversation_key, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (bot_id, hash) DO UPDATE SET conversation_key = excluded.conversation_key`,
      )
      .run(botId, hash, key, at);
    this.db.prepare("DELETE FROM slack_inputs WHERE created_at < ?").run(at - INPUTS_KEPT_MS);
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
