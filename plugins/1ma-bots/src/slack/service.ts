import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { slackAgentText as text, slackLanguage, slackText } from "../../strings.js";
import { BotsError } from "../errors.js";
import { parseHandoff, type HandoffStore, type HostFile } from "../integration-keys.js";
import { chatPromptOf, type PromptResolution } from "../chat/prompts.js";
import { chatConversationOf, inputHash, type TurnPick, type TurnRequest } from "../chat/turns.js";
import { buildReplyDocumentSummary } from "../telegram/orca/main/telegram/telegram-format.js";
import {
  REVOKED,
  SlackApiError,
  type SlackApi,
  type SlackClient,
  type SlackEnvelope,
  type SlackSocket,
} from "./client.js";
import { chunkMarkdown, PARTS_MAX } from "./markdown.js";
import { slackConfigTokenKind } from "./orca/shared/connector-bot-slack-contract.js";
import { redactLocalPaths } from "./orca/shared/connectors/slack-local-paths.js";
import { slackMarkupShownText } from "./orca/shared/connectors/slack-message-markup.js";
import {
  closedMessage,
  in1maMessage,
  PRESS,
  promptButtons,
  promptMessage,
  type PromptMessage,
} from "./prompts.js";
import {
  allowPage,
  createdApp,
  grantOf,
  memberOf,
  rotateConfigToken,
  slackManifest,
} from "./setup.js";
import { dmKey, SlackStore, type SlackApp, type SlackPrompt, type Workspace } from "./store.js";

export const SLACK_TOOLS = [
  "bot_slack_connect",
  "bot_slack_finish",
  "bot_slack_status",
  "bot_slack_disconnect",
  "bot_slack_forget_workspace",
  "bot_slack_send",
] as const;

export const SLACK_TOKEN_NAME = "SLACK_CONFIG_TOKEN";
export const SLACK_HANDOFF_FOLDER = "slack";
// The bots plugin's own route, which the gateway's /s/<app> path leads to.
export const SLACK_PATH = "/slack";
export const SLACK_HEADER = "x-1ma-slack";
export const ALLOW_BASE = "https://hooks.1ma.ai/s";
const TEST_ALLOW_BASE = /^http:\/\/127\.0\.0\.1:\d{2,5}\/s$/u;
const SLK_ID = /^slk_[0-9a-f]{16}$/u;
const TEAM_ID = /^[TE][A-Z0-9]{2,20}$/u;
export const INSTALL_LINK_MS = 30 * 60 * 1000;
// Telegram's values: a direct message older than a day is not answered after a restart.
export const STALE_DM_MS = 24 * 60 * 60 * 1000;
export const TEXT_MAX = 8_000;
const TITLE_MAX = 60;
export const SENDS_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;
// A connection that ended sooner than this counts as a failed one.
const STEADY_MS = 30_000;

// The gateway's address, unless the end-to-end tests stand in for it on loopback.
export function slackAllowBase(testBase: string | undefined, warn: (message: string) => void) {
  if (testBase === undefined || testBase === "") return ALLOW_BASE;
  if (TEST_ALLOW_BASE.test(testBase)) return testBase;
  warn("E2E_SLACK_ALLOW_BASE is not a loopback address and is ignored.");
  return ALLOW_BASE;
}

export interface SlackHost {
  db: Database.Database;
  pluginId: string;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  client: SlackClient;
  allowBase: string;
  // The body of a GET through the gateway, or null when it does not answer.
  probe(url: string): Promise<string | null>;
  warn(message: string): void;
  botOfThread(threadId: string): string | null;
  requireBot(threadId: string): string;
  botName(botId: string): string;
  botRole(botId: string): string;
  mayConfirm(threadId: string): Promise<boolean>;
  storage(threadId: string): Promise<{ hostId: string; root: string }>;
  joinPath(root: string, relative: string): string;
  readFile(file: HostFile): Promise<string | null>;
  removeFile(file: HostFile): Promise<void>;
  handoffs: HandoffStore;
  threadOpen(threadId: string): Promise<boolean>;
  sendToThread(threadId: string, message: string): Promise<void>;
  missingStart(botId: string): string[];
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

export interface SlackTool<Schema extends z.ZodType = z.ZodType> {
  name: (typeof SLACK_TOOLS)[number];
  description: string;
  parameters: Schema;
  execute(params: z.output<Schema>, ctx: { threadId: string }): Promise<string>;
}

const tool = <Schema extends z.ZodType>(definition: SlackTool<Schema>) =>
  definition as unknown as SlackTool;

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// What retrying cannot change: the bot's own setup, or Slack refusing the
// request itself. Anything else is retried.
const lasting = (error: unknown) =>
  (error instanceof BotsError && error.code !== "conflict") ||
  (error instanceof SlackApiError && !error.passing);

const revokedBy = (error: unknown) =>
  error instanceof SlackApiError && error.code !== null && REVOKED.has(error.code);

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
const textOf = (value: unknown) => (typeof value === "string" ? value : null);

const answeredElsewhere = (status: string | null) =>
  status === "resolved" || status === "resolving";

const languageOfRequest = (request: Request) =>
  slackLanguage(request.headers.get("accept-language")?.split(",")[0]?.trim());

export function createSlack(host: SlackHost) {
  const store = new SlackStore(host.db);
  const loops = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const live = new Set<string>();
  // Nonces of gateway checks in flight, with the app address each went to.
  const probes = new Map<string, string>();
  let serving: AbortSignal | null = null;
  // Setting up rotates a workspace's token pair: one setup at a time, so two
  // never spend the same refresh token.
  let setups: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = setups.then(work, work);
    setups = run.catch(() => {});
    return run;
  };

  const apiOf = (app: SlackApp): SlackApi => host.client.api(app.botToken);

  const quietly = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch {
      // Slack may refuse a nicety (a reaction); the message itself went.
    }
  };

  // Markdown in markdown blocks, or one file when that would be many messages.
  const deliver = async (api: SlackApi, channel: string, markdown: string) => {
    const shown = redactLocalPaths(markdown);
    const parts = chunkMarkdown(shown);
    if (parts?.length === 0) return;
    if (parts === null || parts.length > PARTS_MAX) {
      await api.upload({
        channel,
        name: "reply.md",
        content: shown,
        comment: buildReplyDocumentSummary(shown),
      });
      return;
    }
    for (const part of parts)
      await api.call("chat.postMessage", {
        channel,
        text: part,
        blocks: [{ type: "markdown", text: part }],
        unfurl_links: false,
        unfurl_media: false,
      });
  };

  const counted = (botId: string, key: string) => store.marks(botId, key, host.now() - HOUR_MS);
  const count = (botId: string, key: string) =>
    store.mark(botId, key, host.now(), host.now() - HOUR_MS);

  const stopped = async (app: SlackApp) => {
    if (app.botToken === null || !store.revoked(app.botId, app.botToken)) return;
    host.warn(`The Slack app of bot ${app.botId} stopped: its token was revoked`);
    loops.get(app.botId)?.controller.abort();
  };

  // A failure of a call with the bot's token: a revoked token stops the app.
  const watched = async <T>(app: SlackApp, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      if (revokedBy(error)) await stopped(app);
      throw error;
    }
  };

  // A nicety with the bot's token: its failure is let go, a revoked token is not.
  const bestEffort = (app: SlackApp, work: () => Promise<unknown>) => quietly(watched(app, work));

  // A message for the task: into the conversation's task while it is still
  // this bot's and open, otherwise into a new one.
  const forward = async (app: SlackApp, channel: string, ts: string, words: string) => {
    const owner = app.owner!;
    const key = dmKey(app.botId, app.teamId, channel);
    const cut = words.length > TEXT_MAX;
    const kept = cut ? words.slice(0, TEXT_MAX).replace(/[\uD800-\uDBFF]$/u, "") : words;
    const full = [
      text.fromOwner(owner.name, channel, ts),
      kept,
      ...(cut ? [text.cut(TEXT_MAX)] : []),
    ].join("\n");
    const hash = inputHash(full);
    if (store.wasDelivered(hash, app.botId)) return;
    store.noteInput(hash, app.botId, key, host.now());
    const linked = store.conversation(key);
    const stillLinked = () =>
      linked !== null &&
      host.botOfThread(linked.threadId) === app.botId &&
      store.conversation(key)?.threadId === linked.threadId;
    const intoLinked = async () => {
      if (linked === null || !stillLinked() || !(await host.threadOpen(linked.threadId)))
        return false;
      if (!stillLinked()) return false;
      await host.sendToThread(linked.threadId, full);
      store.touch(key, linked.threadId, host.now());
      return true;
    };
    if (!(await intoLinked())) {
      if (linked !== null) store.unlink(key);
      const title = text.title(kept.replace(/\s+/gu, " ").trim().slice(0, TITLE_MAX));
      const threadId = await host.startThread(app.botId, full, title);
      store.link({ key, botId: app.botId, channel, threadId }, host.now());
    }
    store.delivered(hash, app.botId);
    // Orca's working sign: 👀 until the answer, then ✅.
    store.working(app.botId, hash, channel, ts);
    await bestEffort(app, () =>
      apiOf(app).call("reactions.add", { channel, timestamp: ts, name: "eyes" }),
    );
  };

  // Step 1 hears the owner's direct messages alone; people and channels
  // come in later steps.
  const onMessage = async (app: SlackApp, event: unknown) => {
    if (field(event, "channel_type") !== "im") return;
    const subtype = field(event, "subtype");
    if (subtype !== undefined && subtype !== "file_share") return;
    if (field(event, "bot_id") !== undefined) return;
    const user = textOf(field(event, "user"));
    const channel = textOf(field(event, "channel"));
    const ts = textOf(field(event, "ts"));
    if (user === null || channel === null || ts === null || app.owner === null) return;
    if (user === app.botUserId || user !== app.owner.userId) return;
    if (Number(ts) * 1000 < host.now() - STALE_DM_MS) return;
    // As Slack shows it: links as `text (url)`, mentions as names. The
    // channel and ts in the hashed input make a message one handed over once,
    // whichever event or delivery brings it.
    const raw = textOf(field(event, "text")) ?? "";
    const words = (slackMarkupShownText(raw)?.text ?? raw).trim();
    if (words !== "") await forward(app, channel, ts, words);
  };

  const closeMessage = (
    app: SlackApp,
    prompt: Pick<SlackPrompt, "channel" | "ts" | "text" | "blocks">,
    ending: string,
  ) => {
    const { ts } = prompt;
    if (ts === null) return Promise.resolve();
    const message: PromptMessage = { text: prompt.text, blocks: prompt.blocks };
    return bestEffort(app, () =>
      apiOf(app).call("chat.update", {
        channel: prompt.channel,
        ts,
        ...closedMessage(message, ending),
      }),
    );
  };

  // A button answers the request in the task, once; in step 2 every request
  // is in the owner's DM, so only the owner answers.
  const onPress = async (app: SlackApp, body: unknown) => {
    const user = textOf(field(field(body, "user"), "id"));
    const actions = field(body, "actions");
    const press = PRESS.exec(
      (Array.isArray(actions) ? textOf(field(actions[0], "action_id")) : null) ?? "",
    );
    const container = field(body, "container");
    const channel =
      textOf(field(field(body, "channel"), "id")) ?? textOf(field(container, "channel_id"));
    const ts =
      textOf(field(field(body, "message"), "ts")) ?? textOf(field(container, "message_ts"));
    if (press === null || channel === null || app.owner === null || user !== app.owner.userId)
      return;
    const owner = app.owner;
    const language = slackText[slackLanguage(owner.language)];
    const prompt = store.prompt(press[1]!);
    const choice = prompt?.choices[Number(press[2])];
    if (
      prompt === null ||
      choice === undefined ||
      prompt.botId !== app.botId ||
      prompt.channel !== channel ||
      prompt.ts !== ts ||
      host.botOfThread(prompt.threadId) !== app.botId ||
      !store.closePrompt(prompt.id)
    ) {
      await bestEffort(app, () =>
        apiOf(app).call("chat.postEphemeral", {
          channel,
          user: owner.userId,
          text: language.closed,
        }),
      );
      return;
    }
    // An archived task takes no answer, even in bb's undo window. bb takes
    // the same answer again without a word: one given in 1ma is told so.
    const before = (await host.threadOpen(prompt.threadId).catch(() => false))
      ? await host.interactionStatus(prompt.threadId, prompt.interactionId).catch(() => "pending")
      : null;
    if (before !== "pending") {
      await closeMessage(
        app,
        prompt,
        answeredElsewhere(before) ? language.answeredIn1ma : language.closed,
      );
      return;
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
        host.warn(`A Slack answer to task ${prompt.threadId} was not taken: ${reasonOf(error)}`);
        return;
      }
      await closeMessage(
        app,
        prompt,
        answeredElsewhere(status) ? language.answeredIn1ma : language.closed,
      );
      return;
    }
    await closeMessage(
      app,
      prompt,
      choice.outcome === "allowed"
        ? language.allowedBy(owner.name)
        : choice.outcome === "denied"
          ? language.deniedBy(owner.name)
          : language.chosenBy(choice.label, owner.name),
    );
  };

  const onEvent = async (botId: string, payload: string) => {
    const app = store.app(botId);
    if (app?.state !== "installed") return;
    const body: unknown = JSON.parse(payload);
    if (field(body, "type") === "block_actions") {
      await onPress(app, body);
      return;
    }
    const event = field(body, "event");
    switch (field(event, "type")) {
      case "app_uninstalled":
        await stopped(app);
        return;
      case "tokens_revoked": {
        const bots = field(field(event, "tokens"), "bot");
        if (Array.isArray(bots) && bots.includes(app.botUserId)) await stopped(app);
        return;
      }
      case "message":
        await onMessage(app, event);
        return;
      default:
        return;
    }
  };

  // Kept before Slack hears it arrived: Slack sends an unacknowledged
  // delivery again, and one kept is handled once.
  const keep =
    (botId: string, appId: string, wake: () => void) => async (envelope: SlackEnvelope) => {
      if (envelope.type === "events_api" && field(envelope.body, "api_app_id") === appId) {
        const event = field(envelope.body, "event");
        const key = textOf(field(envelope.body, "event_id")) ?? envelope.id;
        store.keepEvent(
          botId,
          appId,
          key,
          textOf(field(event, "type")) ?? "",
          JSON.stringify(envelope.body),
          host.now(),
        );
      }
      // A button press: Slack does not send it again, so its envelope is its key.
      if (
        envelope.type === "interactive" &&
        field(envelope.body, "type") === "block_actions" &&
        field(envelope.body, "api_app_id") === appId
      )
        store.keepEvent(
          botId,
          appId,
          `press:${envelope.id}`,
          "block_actions",
          JSON.stringify(envelope.body),
          host.now(),
        );
      await envelope.ack();
      wake();
    };

  // The kept deliveries of one bot, in order; a passing failure is tried again.
  const drain = async (botId: string, signal: AbortSignal) => {
    let backoff = BACKOFF_MIN_MS;
    const failing = new Set<string>();
    while (!signal.aborted) {
      const next = store.nextEvent(botId);
      if (next === null) return;
      try {
        await onEvent(botId, next.payload);
      } catch (error) {
        if (!lasting(error) && !revokedBy(error)) {
          if (!failing.has(next.eventKey))
            host.warn(
              `Slack event ${next.eventKey} of bot ${botId} failed and is retried: ${reasonOf(error)}`,
            );
          failing.add(next.eventKey);
          await host.sleep(backoff, signal);
          backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
          continue;
        }
        host.warn(`Slack event ${next.eventKey} of bot ${botId} is skipped: ${reasonOf(error)}`);
        const app = store.app(botId);
        if (app !== null && revokedBy(error)) await stopped(app);
        const owner = app?.owner;
        if (error instanceof BotsError && app?.state === "installed" && owner != null)
          await bestEffort(app, () =>
            apiOf(app).call("chat.postMessage", {
              channel: owner.userId,
              text: slackText[slackLanguage(owner.language)].startFailed,
            }),
          );
      }
      failing.delete(next.eventKey);
      backoff = BACKOFF_MIN_MS;
      store.eventHandled(botId, next.eventKey, host.now());
    }
  };

  // One Socket Mode connection at a time, opened again when Slack ends it,
  // until the app stops, is disconnected or the plugin stops.
  const connectLoop = async (botId: string, signal: AbortSignal, wake: () => void) => {
    let backoff = BACKOFF_MIN_MS;
    while (!signal.aborted) {
      const app = store.app(botId);
      if (app?.state !== "installed" || app.appToken === null || app.appId === null) return;
      let socket: SlackSocket;
      try {
        socket = await host.client.socket(app.appToken, keep(botId, app.appId, wake), signal);
      } catch (error) {
        if (signal.aborted) return;
        if (revokedBy(error)) {
          await stopped(app);
          return;
        }
        host.warn(`Slack connection of bot ${botId} failed and is tried again: ${reasonOf(error)}`);
        await host.sleep(backoff, signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
        continue;
      }
      const opened = host.now();
      live.add(botId);
      const close = () => void socket.close().catch(() => {});
      signal.addEventListener("abort", close, { once: true });
      if (signal.aborted) close();
      await socket.closed;
      signal.removeEventListener("abort", close);
      live.delete(botId);
      if (signal.aborted) return;
      backoff =
        host.now() - opened >= STEADY_MS ? BACKOFF_MIN_MS : Math.min(backoff * 2, BACKOFF_MAX_MS);
      await host.sleep(backoff, signal);
    }
  };

  const startLoop = (botId: string) => {
    if (serving === null || serving.aborted || loops.has(botId)) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([serving, controller.signal]);
    let chain: Promise<void> = Promise.resolve();
    const wake = () => {
      chain = chain
        .then(() => drain(botId, signal))
        .catch((error: unknown) =>
          host.warn(`Slack events of bot ${botId} stopped: ${reasonOf(error)}`),
        );
    };
    const done = (async () => {
      wake();
      await connectLoop(botId, signal, wake).catch((error: unknown) =>
        host.warn(`Slack connection of bot ${botId} stopped: ${reasonOf(error)}`),
      );
      controller.abort();
      for (let last = chain; ; last = chain) {
        await last;
        if (last === chain) break;
      }
    })().finally(() => {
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
    for (const app of store.installed()) startLoop(app.botId);
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.all([...loops.values()].map((loop) => loop.done));
    loops.clear();
  };

  // The conversation an ended turn answers: only a turn made of nothing but
  // this conversation's Slack messages, in a task still the bot's.
  const answering = async (threadId: string, pick: TurnPick) => {
    const botId = host.botOfThread(threadId);
    if (botId === null) return null;
    const app = store.app(botId);
    if (app?.state !== "installed" || app.owner === null) return null;
    if (store.conversationOfThread(threadId, botId) === null) return null;
    const requests = await host.turnRequests(threadId, pick);
    const key = chatConversationOf(requests, host.pluginId, (hash) =>
      store.conversationOfInput(hash, botId),
    );
    if (key === null || requests === null) return null;
    const conversation = store.conversation(key);
    if (conversation?.threadId !== threadId || host.botOfThread(threadId) !== botId) return null;
    const current = store.app(botId);
    if (current?.state !== "installed" || current.botToken !== app.botToken) return null;
    // The messages this turn took, by their inputs: only they are settled.
    const inputs = requests.flatMap((request) =>
      request.groups.flatMap(([words]) =>
        words?.type === "text" ? [inputHash(words.text ?? "")] : [],
      ),
    );
    return { app: current, conversation, inputs };
  };

  const reported = (threadId: string, work: () => Promise<void>) =>
    work().catch((error: unknown) =>
      host.warn(`Could not answer in Slack for task ${threadId}: ${reasonOf(error)}`),
    );

  const answered = async (app: SlackApp, inputs: readonly string[], done: boolean) => {
    for (const { channel, ts } of store.takeWorking(app.botId, inputs)) {
      await bestEffort(app, () =>
        apiOf(app).call("reactions.remove", { channel, timestamp: ts, name: "eyes" }),
      );
      if (done)
        await bestEffort(app, () =>
          apiOf(app).call("reactions.add", { channel, timestamp: ts, name: "white_check_mark" }),
        );
    }
  };

  // Requests answered in 1ma, or no longer waited on, lose their buttons.
  const settle = (threadId: string) =>
    reported(threadId, async () => {
      for (const prompt of store.openPrompts(threadId)) {
        const status = await host.interactionStatus(threadId, prompt.interactionId);
        if (status === "pending" || status === "resolving") continue;
        const app = store.app(prompt.botId);
        if (app === null || !store.closePrompt(prompt.id)) continue;
        // The post may have landed during the lookup: close the message it made.
        const closed = store.prompt(prompt.id) ?? prompt;
        const language = slackText[slackLanguage(app.owner?.language)];
        await closeMessage(
          app,
          closed,
          answeredElsewhere(status) ? language.answeredIn1ma : language.closed,
        );
      }
    });

  // A request the task now waits on, in a turn that came from Slack: buttons
  // when they can answer it, otherwise a pointer to the task in 1ma.
  const onPending = (threadId: string, request: WaitingRequest) =>
    reported(threadId, async () => {
      // A request of no turn (a plugin's card) cannot be tied to Slack.
      if (request.status !== "pending" || request.turnId === null) return;
      // bb tells of no answer given in 1ma; a new request is the next sign of one.
      await settle(threadId);
      const found = await answering(threadId, { turnId: request.turnId });
      if (found === null) return;
      const { app, conversation } = found;
      const language = slackLanguage(app.owner!.language);
      const prompt = chatPromptOf(request.payload, slackText[language]);
      if (prompt === null) return;
      const botName = host.botName(app.botId);
      const message =
        prompt.kind === "buttons"
          ? promptMessage(prompt, botName, language)
          : in1maMessage(botName, await host.threadTitle(threadId), language);
      // The title was awaited: the task may have left the bot meanwhile.
      if (
        host.botOfThread(threadId) !== app.botId ||
        store.conversation(conversation.key)?.threadId !== threadId ||
        store.app(app.botId)?.botToken !== app.botToken
      )
        return;
      const id = randomBytes(8).toString("hex");
      const choices = prompt.kind === "buttons" ? prompt.choices : [];
      const added = store.addPrompt(
        {
          id,
          botId: app.botId,
          threadId,
          interactionId: request.id,
          channel: conversation.channel,
          text: message.text,
          blocks: message.blocks,
          choices,
        },
        host.now(),
      );
      if (!added) return;
      try {
        const sent = await watched(app, () =>
          apiOf(app).call<{ channel?: unknown; ts?: unknown }>("chat.postMessage", {
            channel: conversation.channel,
            text: message.text,
            blocks: [
              ...message.blocks,
              ...(choices.length > 0 ? [promptButtons(id, choices)] : []),
            ],
            unfurl_links: false,
            unfurl_media: false,
          }),
        );
        const ts = textOf(sent.ts);
        const channel = textOf(sent.channel) ?? conversation.channel;
        if (ts === null || store.setPromptMessage(id, channel, ts)) return;
        // Closed or forgotten while it was being posted: its buttons go now.
        const status = await host.interactionStatus(threadId, request.id).catch(() => null);
        const words = slackText[language];
        await closeMessage(
          app,
          { channel, ts, ...message },
          answeredElsewhere(status) ? words.answeredIn1ma : words.closed,
        );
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
      const { app, conversation, inputs } = found;
      await watched(app, () => deliver(apiOf(app), conversation.channel, lastText));
      await answered(app, inputs, true);
    });

  const onFailed = (threadId: string) =>
    reported(threadId, async () => {
      await settle(threadId);
      const found = await answering(threadId, { ended: false });
      if (found === null) return;
      const { app, conversation, inputs } = found;
      await watched(app, () =>
        apiOf(app).call("chat.postMessage", {
          channel: conversation.channel,
          text: slackText[slackLanguage(app.owner!.language)].taskFailed,
        }),
      );
      await answered(app, inputs, false);
    });

  // A GET through the gateway to this server's own route: Slack's page after
  // Allow comes the same way, so without it the owner would end on an error.
  const reachable = async (slkId: string) => {
    const nonce = randomBytes(16).toString("hex");
    probes.set(nonce, slkId);
    try {
      return (await host.probe(`${host.allowBase}/${slkId}?probe=${nonce}`)) === nonce;
    } finally {
      probes.delete(nonce);
    }
  };

  const needGateway = async (slkId: string) => {
    if (!(await reachable(slkId))) throw new BotsError("conflict", text.noGateway);
  };
  const newSlkId = () => `slk_${randomBytes(8).toString("hex")}`;

  const installLink = (app: SlackApp, expectedUser: string) => {
    const state = randomBytes(24).toString("base64url");
    if (!store.newInstall(app.botId, state, host.now() + INSTALL_LINK_MS, expectedUser))
      throw new BotsError("conflict", text.notInstalled(app.state));
    const link = new URL(app.authorizeUrl!);
    link.searchParams.set("redirect_uri", `${host.allowBase}/${app.slkId}`);
    link.searchParams.set("state", state);
    return JSON.stringify({
      state: "created",
      link: link.toString(),
      next: text.installLink(link.toString()),
    });
  };

  // Every use of a workspace's token pair rotates it; the new pair is kept
  // before the config token is used.
  // A kept pair Slack refuses is forgotten: it cannot work again.
  const rotate = async (refreshToken: string, keptFor: string | null): Promise<Workspace> => {
    let workspace: Workspace;
    try {
      workspace = await rotateConfigToken(host.client.api(null), refreshToken, host.now());
    } catch (error) {
      if (!(error instanceof SlackApiError) || error.passing)
        throw new BotsError("conflict", text.unreachable);
      if (keptFor === null) throw new BotsError("conflict", text.tokenRefused(error.reason));
      store.forgetWorkspace(keptFor);
      throw new BotsError("conflict", text.storedRefused(error.reason));
    }
    store.keepWorkspace(workspace, host.now());
    return workspace;
  };

  const createApp = async (botId: string, workspace: Workspace, slkId: string) => {
    // Read before the row is written, with no wait between: a bot removed
    // meanwhile fails here and leaves nothing.
    const name = host.botName(botId);
    const manifest = slackManifest(
      { name, role: host.botRole(botId) },
      `${host.allowBase}/${slkId}`,
    );
    store.beginApp({
      botId,
      slkId,
      teamId: workspace.teamId,
      appName: manifest.display_information.name,
      expectedUser: workspace.grantUser,
      at: host.now(),
    });
    let answer: unknown;
    try {
      answer = await host.client.api(workspace.configToken).call("apps.manifest.create", {
        manifest: JSON.stringify(manifest),
        generate_app_token: true,
      });
    } catch (error) {
      // Slack answered no: nothing was made.
      if (error instanceof SlackApiError && !error.passing) {
        store.dropUncertain(botId);
        throw new BotsError("conflict", text.refused(error.reason));
      }
      throw new BotsError("conflict", text.uncertain(name));
    }
    const made = createdApp(answer);
    if (made === null || !made.authorizeUrl.startsWith("https://") || !store.created(botId, made))
      throw new BotsError("conflict", text.uncertain(name));
    return installLink(store.app(botId)!, workspace.grantUser);
  };

  const checkApp = (botId: string) => {
    const app = store.app(botId);
    if (app?.state === "installed") throw new BotsError("conflict", text.alreadyInstalled);
    if (app?.state === "token_revoked") throw new BotsError("conflict", text.stopped);
    if (app?.state === "uncertain")
      throw new BotsError("conflict", text.uncertain(host.botName(botId)));
    return app;
  };

  // Every link and form needs the gateway first: without it Slack's page
  // after Allow would not load.
  const newApp = async (botId: string, workspace: () => Promise<Workspace>) => {
    const slkId = newSlkId();
    await needGateway(slkId);
    return createApp(botId, await workspace(), slkId);
  };

  const ownerTurn = async (threadId: string, action: string) => {
    if (!(await host.mayConfirm(threadId)))
      throw new BotsError("forbidden", text.ownerOnly(action));
  };

  const requireStart = (botId: string) => {
    const missing = host.missingStart(botId);
    if (missing.length > 0) throw new BotsError("invalid", text.notConfigured(missing));
  };

  // A form is kept only for a task that is still the bot's: a bot removed
  // during a wait keeps none.
  const stillOf = (threadId: string, botId: string) => {
    if (host.botOfThread(threadId) !== botId) throw new BotsError("conflict", text.reassigned);
  };

  const openForm = async (threadId: string, botId: string) => {
    const { hostId, root } = await host.storage(threadId);
    stillOf(threadId, botId);
    const file = {
      hostId,
      path: host.joinPath(root, `${SLACK_HANDOFF_FOLDER}/${randomBytes(12).toString("hex")}.env`),
    };
    const previous = host.handoffs.replace(threadId, {
      purpose: "slack",
      botId,
      projectId: "",
      names: [SLACK_TOKEN_NAME],
      file,
    });
    if (previous !== null) await host.removeFile(previous.file);
    stillOf(threadId, botId);
    const kept = host.handoffs.peek(threadId)?.file;
    if (kept?.hostId !== file.hostId || kept.path !== file.path)
      throw new BotsError("conflict", text.replaced);
    return JSON.stringify({ file: file.path, next: text.prepared(file.path) });
  };

  const connect = async (
    threadId: string,
    input: { workspace?: string | undefined; newWorkspace?: boolean | undefined },
  ) => {
    const botId = host.requireBot(threadId);
    await ownerTurn(threadId, text.actions.connect);
    requireStart(botId);
    return exclusive(async () => {
      const app = checkApp(botId);
      // A link again for the account the app waits for; only a new paste for
      // this bot changes that account.
      if (app !== null && input.newWorkspace !== true) {
        await needGateway(app.slkId);
        return installLink(app, app.expectedUser);
      }
      const teams = store.workspaces();
      if (input.newWorkspace === true || (input.workspace === undefined && teams.length === 0)) {
        await needGateway(app?.slkId ?? newSlkId());
        return openForm(threadId, botId);
      }
      let team: string;
      if (input.workspace !== undefined) {
        if (!teams.includes(input.workspace))
          throw new BotsError("not_found", text.unknownWorkspace);
        team = input.workspace;
      } else if (teams.length > 1)
        return JSON.stringify({ workspaces: teams, next: text.pickWorkspace(teams) });
      else team = teams[0]!;
      return newApp(botId, async () => {
        const kept = store.workspace(team);
        if (kept === null) throw new BotsError("not_found", text.unknownWorkspace);
        return rotate(kept.refreshToken, team);
      });
    });
  };

  const finish = async (threadId: string) => {
    const handoff = host.handoffs.take(threadId, "slack");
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
        stillOf(threadId, handoff.botId);
        host.handoffs.putBack(threadId, handoff);
        throw new BotsError("conflict", text.notWritten);
      }
      // The token is in memory now: the file goes before any wait on Slack.
      removed = true;
      await host.removeFile(handoff.file);
      if (handoff.botId !== botId) throw new BotsError("conflict", text.reassigned);
      const parsed = parseHandoff(content, [SLACK_TOKEN_NAME]);
      if (!parsed.ok) throw new BotsError("invalid", text.notFresh);
      const token = parsed.values.get(SLACK_TOKEN_NAME)!.trim();
      const kind = slackConfigTokenKind(token);
      if (kind === "access") throw new BotsError("invalid", text.accessPasted);
      if (kind !== "refresh") throw new BotsError("invalid", text.notAToken);
      return await exclusive(async () => {
        const app = checkApp(botId);
        if (app === null) return newApp(botId, () => rotate(token, null));
        // A new grant while the app waits for Allow: its account is the one that must approve.
        await needGateway(app.slkId);
        const workspace = await rotate(token, null);
        if (workspace.teamId !== app.teamId)
          throw new BotsError("conflict", text.otherWorkspace(app.teamId));
        if (host.botOfThread(threadId) !== botId) throw new BotsError("conflict", text.reassigned);
        return installLink(app, workspace.grantUser);
      });
    } finally {
      if (!unwritten && !removed) await host.removeFile(handoff.file);
    }
  };

  // Slack sends the owner's browser here after Allow, through the gateway.
  const allow = async (request: Request): Promise<Response> => {
    const slkId = request.headers.get(SLACK_HEADER) ?? "";
    if (!SLK_ID.test(slkId)) return new Response(null, { status: 404 });
    const url = new URL(request.url);
    const nonce = url.searchParams.get("probe");
    if (nonce !== null)
      return probes.get(nonce) === slkId
        ? new Response(nonce, {
            headers: { "content-type": "text/plain", "cache-control": "no-store" },
          })
        : new Response(null, { status: 404 });
    const app = store.appBySlkId(slkId);
    if (app === null) return new Response(null, { status: 404 });
    const language = languageOfRequest(request);
    const page = slackText[language];
    const bot = host.botName(app.botId);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (code === null || state === null) return allowPage(language, page.expired(bot), 400);
    const taken = store.takeInstall(slkId, state, host.now());
    if (taken === null) return allowPage(language, page.expired(bot), 400);
    let answer: unknown;
    try {
      answer = await host.client.api(null).call("oauth.v2.access", {
        client_id: taken.clientId,
        client_secret: taken.clientSecret,
        code,
        redirect_uri: `${host.allowBase}/${slkId}`,
      });
    } catch (error) {
      host.warn(`Slack did not install the app of bot ${app.botId}: ${reasonOf(error)}`);
      return allowPage(language, page.expired(bot), 502);
    }
    const grant = grantOf(answer);
    if (grant === null) {
      host.warn(`Slack's install answer for bot ${app.botId} lacked its token`);
      return allowPage(language, page.expired(bot), 502);
    }
    const api = host.client.api(grant.botToken);
    // Nothing of a refused install is kept, and Slack forgets its token too.
    const refuse = async (failure: "other_user" | "not_member", line: string) => {
      store.oauthFailed(taken, failure);
      await quietly(api.call("auth.revoke"));
      return allowPage(language, line, 403);
    };
    if (grant.teamId !== taken.teamId || grant.userId !== taken.expectedUser)
      return refuse("other_user", page.otherUser(bot));
    let member: ReturnType<typeof memberOf>;
    try {
      member = memberOf(
        await api.call("users.info", { user: grant.userId, include_locale: true }),
        grant.userId,
      );
    } catch (error) {
      host.warn(`Slack did not tell who installed the app of bot ${app.botId}: ${reasonOf(error)}`);
      await quietly(api.call("auth.revoke"));
      return allowPage(language, page.expired(bot), 502);
    }
    if (member === null) return refuse("not_member", page.notMember);
    const installed = store.install(taken, {
      botToken: grant.botToken,
      botUserId: grant.botUserId,
      teamName: grant.teamName,
      owner: { userId: grant.userId, ...member },
      at: host.now(),
    });
    if (!installed) {
      await quietly(api.call("auth.revoke"));
      return allowPage(language, page.expired(bot), 409);
    }
    const current = store.app(app.botId)!;
    await bestEffort(current, () =>
      api.call("chat.postMessage", {
        channel: grant.userId,
        text: slackText[slackLanguage(member.language)].greeting(bot),
      }),
    );
    startLoop(app.botId);
    return allowPage(language, page.installed(bot));
  };

  const tools: SlackTool[] = [
    tool({
      name: "bot_slack_connect",
      description: text.tools.connect,
      parameters: z.object({
        workspace: z.string().regex(TEAM_ID).optional(),
        newWorkspace: z.boolean().optional(),
      }),
      execute: (input, ctx) => connect(ctx.threadId, input),
    }),
    tool({
      name: "bot_slack_finish",
      description: text.tools.finish,
      parameters: z.object({}),
      execute: (_input, ctx) => finish(ctx.threadId),
    }),
    tool({
      name: "bot_slack_status",
      description: text.tools.status,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        const workspaces = store.workspaces();
        const app = store.app(botId);
        if (app === null)
          return JSON.stringify({ state: "not_created", workspaces, next: text.notConnected });
        // A link refused at once is spent, not expired: oauthFailure says why.
        const expired =
          app.state === "created" &&
          app.oauthFailure === null &&
          (app.installExpiresAt === null || app.installExpiresAt <= host.now());
        return JSON.stringify({
          state: expired ? "grant_expired" : app.state,
          appName: app.appName,
          workspace: app.teamId,
          ...(app.teamName !== "" && { workspaceName: app.teamName }),
          ...(app.oauthFailure !== null && { oauthFailure: app.oauthFailure }),
          owner: app.owner?.name ?? null,
          connectionUp: live.has(botId),
          workspaces,
        });
      },
    }),
    tool({
      name: "bot_slack_disconnect",
      description: text.tools.disconnect,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        await ownerTurn(ctx.threadId, text.actions.disconnect);
        if (store.app(botId) === null) throw new BotsError("not_found", text.notConnected);
        await stopLoop(botId);
        store.forget(botId);
        return JSON.stringify({ disconnected: true, next: text.disconnected });
      },
    }),
    tool({
      name: "bot_slack_forget_workspace",
      description: text.tools.forgetWorkspace,
      parameters: z.object({ workspace: z.string().regex(TEAM_ID).optional() }),
      execute: async ({ workspace }, ctx) => {
        host.requireBot(ctx.threadId);
        await ownerTurn(ctx.threadId, text.actions.forget);
        return exclusive(async () => {
          const teams = (workspace === undefined ? store.workspaces() : [workspace]).filter(
            (team) => store.forgetWorkspace(team),
          );
          return JSON.stringify({ forgotten: teams, next: text.forgotten(teams) });
        });
      },
    }),
    tool({
      name: "bot_slack_send",
      description: text.tools.send,
      parameters: z.object({ text: z.string().trim().min(1).max(TEXT_MAX) }),
      execute: async ({ text: message }, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        const app = store.app(botId);
        if (app === null) throw new BotsError("not_found", text.notConnected);
        if (app.state === "token_revoked") throw new BotsError("conflict", text.stopped);
        if (app.state !== "installed" || app.owner === null)
          throw new BotsError("conflict", text.notInstalled(app.state));
        if (counted(botId, "send") >= SENDS_PER_HOUR)
          throw new BotsError("conflict", text.overLimit);
        count(botId, "send");
        try {
          await watched(app, async () => {
            const opened = await apiOf(app).call("conversations.open", {
              users: app.owner!.userId,
            });
            const channel = textOf(field(field(opened, "channel"), "id"));
            if (channel === null)
              throw new SlackApiError("conversations.open", null, "an answer without its channel");
            await deliver(apiOf(app), channel, message);
          });
        } catch (error) {
          if (error instanceof SlackApiError)
            throw new BotsError("conflict", text.sendFailed(error.reason));
          throw error;
        }
        return JSON.stringify({ sent: true });
      },
    }),
  ];

  return {
    tools,
    serve,
    allow,
    onIdle,
    onFailed,
    onPending,
    onActive: settle,
    // The bot was deleted: its rows went with it.
    forgetBot: async (botId: string) => {
      await stopLoop(botId);
      for (const handoff of host.handoffs.takeAllOf(botId))
        await host
          .removeFile(handoff.file)
          .catch((error: unknown) =>
            host.warn(
              `The secure form file of deleted bot ${botId} was not removed: ${reasonOf(error)}`,
            ),
          );
    },
    // What the bot's next task is told: an app that stopped by itself.
    notice: (botId: string) =>
      store.app(botId)?.state === "token_revoked" ? text.stoppedNotice : null,
    // A task deleted or moved to another bot: Slack no longer writes into it
    // and its requests are no longer answered there.
    forgetThread: (threadId: string) =>
      reported(threadId, async () => {
        for (const prompt of store.unlinkThread(threadId)) {
          const app = store.app(prompt.botId);
          if (app !== null)
            await closeMessage(app, prompt, slackText[slackLanguage(app.owner?.language)].closed);
        }
      }),
  };
}
