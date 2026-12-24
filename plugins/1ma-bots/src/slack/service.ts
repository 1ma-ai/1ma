import { randomBytes } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import {
  agentText,
  fileAgentText as fileText,
  slackAgentText as text,
  slackLanguage,
  slackText,
  type SlackPlace,
} from "../../strings.js";
import { BotsError } from "../errors.js";
import { parseHandoff, type HandoffStore, type HostFile } from "../integration-keys.js";
import type { ChatFile, TaskAttachment } from "../chat/attach.js";
import {
  FREE_SENDS,
  type CardAction,
  type ChatSchedules,
  type PartSends,
} from "../chat/schedules.js";
import type { FileChannel, FileTarget, OutFile } from "../chat/send-file.js";
import { chatPromptOf, type PromptResolution } from "../chat/prompts.js";
import { fenceQuotedText, inlineUntrusted } from "../routines/orca/quoted-text-fence.js";
import { withoutQuiet } from "../chat/quiet.js";
import { chatConversationOf, inputHash, type TurnPick, type TurnRequest } from "../chat/turns.js";
import { isRunning, stopTurn, type StopHost } from "../chat/stop.js";
import { buildReplyDocumentSummary } from "../telegram/orca/main/telegram/telegram-format.js";
import {
  REVOKED,
  SlackApiError,
  type SlackApi,
  type SlackClient,
  type SlackEnvelope,
  type SlackSocket,
} from "./client.js";
import { fetchFiles, filesOf, refused, type FileNote, type SlackFileRef } from "./files.js";
import { chunkMarkdown, PARTS_MAX } from "./markdown.js";
import { slackConfigTokenKind } from "./orca/shared/connector-bot-slack-contract.js";
import { redactLocalPaths } from "./orca/shared/connectors/slack-local-paths.js";
import { shownName } from "./orca/shared/connector-asker-prompt.js";
import { slackMarkupShownText } from "./orca/shared/connectors/slack-message-markup.js";
import {
  accessButtons,
  accessMessage,
  ASK,
  closedMessage,
  DECIDE,
  in1maMessage,
  PRESS,
  promptButtons,
  promptMessage,
  resultTitle,
  strangerNote,
  TASK_PRESS,
  withoutButtons,
  type PromptMessage,
} from "./prompts.js";
import { slackSchedules } from "./schedules.js";
import {
  allowPage,
  createdApp,
  grantOf,
  memberOf,
  personOf,
  rotateConfigToken,
  slackManifest,
  timezoneOf,
} from "./setup.js";
import {
  accessHold,
  dmKey,
  SlackStore,
  threadKey,
  type Conversation,
  type SlackApp,
  type Granted,
  type InputRequester,
  type SlackPerson,
  type SlackPrompt,
  type Workspace,
} from "./store.js";

export const SLACK_TOOLS = [
  "bot_slack_connect",
  "bot_slack_finish",
  "bot_slack_status",
  "bot_slack_disconnect",
  "bot_slack_forget_workspace",
  "bot_slack_send",
  "bot_slack_people",
  "bot_slack_leave_thread",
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
export const STALE_CHANNEL_MS = 30 * 60 * 1000;
// Orca's caps on what came before in a thread.
export const CONTEXT_MAX = 20;
const REPLIES_MAX = 200;
// Pages of a thread read for what came before a mention, oldest first.
const REPLY_PAGES = 5;
// How long a mention event waits for its message event, which knows the
// channel's type; Slack sends the two together.
const MENTION_WAIT_MS = 2_000;
const CONTEXT_SUBTYPES = new Set(["file_share", "thread_broadcast", "bot_message", "me_message"]);
export const TEXT_MAX = 8_000;
const TITLE_MAX = 60;
export const SENDS_PER_HOUR = 20;
// Telegram's values: a person's turns an hour, and the owner's access requests an hour.
export const PERSON_MESSAGES_PER_HOUR = 30;
export const ACCESS_REQUESTS_PER_HOUR = 10;
// People search reads at most this many pages of the workspace's members.
const SEARCH_PAGES = 5;
const FOUND_MAX = 20;
const LISTED_MAX = 50;
const USER_ID = /^[UW][A-Z0-9]{2,20}$/u;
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
  // The operator's stored pause of taking messages, one for every service.
  intakePaused(): boolean;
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
  // What 1ma's voice service heard in a voice clip, or null without a service or text.
  transcribe(file: ChatFile): Promise<string | null>;
  // Files a message brought, uploaded into the task's project.
  attachTo(threadId: string, files: readonly ChatFile[]): Promise<TaskAttachment[]>;
  // The message and the files uploaded for it.
  sendToThread(
    threadId: string,
    message: string,
    attached: readonly TaskAttachment[],
  ): Promise<void>;
  missingStart(botId: string): string[];
  // Null when `proceed` turned false before the task was started: checked
  // after the files are uploaded, right before the start.
  startThread(
    botId: string,
    message: string,
    title: string,
    files: readonly ChatFile[],
    proceed: () => boolean,
  ): Promise<string | null>;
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
  schedules: ChatSchedules;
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

// A person as the agent and the owner read them: the handle is theirs to pick.
const whoOf = (person: SlackPerson) =>
  person.handle === "" || person.handle === person.name
    ? person.name
    : `${person.name} (@${person.handle})`;

// Where a message was written: null for a DM; undefined for what the bot
// does not take (group DMs, a mention event outside a channel).
const placeOf = (
  type: unknown,
  mention: boolean,
  channel: string,
): SlackPlace | null | undefined => {
  if (type === "im") return null;
  if (type === "channel" || type === "group") return type;
  return type === undefined && mention && /^[CG]/u.test(channel) ? "unknown" : undefined;
};

// A message the bot takes: root is the thread's first message (the message
// itself for a DM or a new thread).
interface Incoming {
  user: string;
  channel: string;
  ts: string;
  root: string;
  place: SlackPlace | null;
  words: string;
  files: SlackFileRef[];
  mentioned: boolean;
}

// A mention with nothing else: the request is in the thread above it.
const bareOf = (message: Incoming) =>
  message.words === "" && message.files.length === 0 && message.mentioned;

// The task's line about one file the message carried; names and types are the sender's.
const fileLine = (note: FileNote, told: boolean, heard: ReadonlyMap<ChatFile, string | null>) => {
  if (note.kind === "too_large") return text.tooLarge(inlineUntrusted(note.name), told);
  if (note.kind === "failed") return text.notFetched(inlineUntrusted(note.name), told);
  const { file } = note;
  if (note.voice) {
    const name = inlineUntrusted(file.name);
    const size = file.bytes.byteLength;
    return heard.get(file) == null ? text.voiceUnheard(name, size) : text.voiceHeard(name, size);
  }
  return text.attached(
    inlineUntrusted(file.name),
    inlineUntrusted(file.mimeType),
    file.bytes.byteLength,
  );
};

// A message that only asks to stop: Slack's slash commands need the app's
// manifest and do not work in thread replies, so a plain word, as Hermes does.
const STOP_WORD = /^(?:!?stop|стоп)$/iu;

const answeredElsewhere = (status: string | null) =>
  status === "resolved" || status === "resolving";

const languageOfRequest = (request: Request) =>
  slackLanguage(request.headers.get("accept-language")?.split(",")[0]?.trim());

export function createSlack(host: SlackHost) {
  const store = new SlackStore(host.db);
  const tasks = host.schedules;
  // People's zones in Slack, looked up once an hour.
  const zones = new Map<string, { zone: string | null; at: number }>();
  const loops = new Map<string, { controller: AbortController; done: Promise<void> }>();
  const live = new Set<string>();
  // Nonces of gateway checks in flight, with the app address each went to.
  const probes = new Map<string, string>();
  let serving: AbortSignal | null = null;
  const oneAtATime = () => {
    let last: Promise<unknown> = Promise.resolve();
    return <T>(work: () => Promise<T>): Promise<T> => {
      const run = last.then(work);
      last = run.catch(() => {});
      return run;
    };
  };
  // Setting up rotates a workspace's token pair: one setup at a time, so two
  // never spend the same refresh token.
  const exclusive = oneAtATime();
  // The pause and a disconnect: opening intake never opens a connection that
  // another change is still closing.
  const connectionChange = oneAtATime();

  const apiOf = (app: SlackApp): SlackApi => host.client.api(app.botToken);

  const quietly = async (work: Promise<unknown>) => {
    try {
      await work;
    } catch {
      // Slack may refuse a nicety (a reaction); the message itself went.
    }
  };

  // Markdown in markdown blocks, or one file when that would be many messages.
  // In a channel, always inside the conversation's thread. A scheduled task's
  // result has its name above it.
  const deliver = async (
    api: SlackApi,
    channel: string,
    markdown: string,
    threadTs: string | null = null,
    title: string | null = null,
    sends: PartSends = FREE_SENDS,
  ) => {
    const shown = redactLocalPaths(markdown);
    const parts = chunkMarkdown(shown);
    if (parts?.length === 0) return;
    if (parts === null || parts.length > PARTS_MAX) {
      await api.upload(
        {
          channel,
          threadTs,
          name: "reply.md",
          content: shown,
          comment: [...(title === null ? [] : [title]), buildReplyDocumentSummary(shown)].join(
            "\n",
          ),
        },
        () => sends.before(),
      );
      sends.sent();
      return;
    }
    for (const [index, part] of parts.entries()) {
      sends.before();
      await api.call("chat.postMessage", {
        channel,
        ...(threadTs !== null && { thread_ts: threadTs }),
        text: part,
        blocks: [
          ...(title === null || index > 0 ? [] : [resultTitle(title)]),
          { type: "markdown", text: part },
        ],
        unfurl_links: false,
        unfurl_media: false,
      });
      sends.sent();
    }
  };

  // One message is handed over once, whichever event or delivery brings it.
  const messageId = (channel: string, ts: string) => inputHash(`slack-message:${channel}:${ts}`);
  const handed = (app: SlackApp, channel: string, ts: string) =>
    store.wasDelivered(messageId(channel, ts), app.botId);

  const counted = (botId: string, key: string) => store.marks(botId, key, host.now() - HOUR_MS);
  const count = (botId: string, key: string) =>
    store.mark(botId, key, host.now(), host.now() - HOUR_MS);

  const stopped = async (app: SlackApp) => {
    if (app.botToken === null || !store.revoked(app.botId, app.botToken)) return;
    tasks.forget("slack", app.botId);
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

  // What came before a mention partway through a thread, for a task that
  // starts there (Orca's context items and caps): people with access by name,
  // anyone else and other apps labelled as such, all of it fenced. After a
  // bare mention the writer's own messages since the bot last answered are
  // their request; older ones are context.
  const threadContext = async (app: SlackApp, message: Incoming) => {
    const owner = app.owner!;
    const bare = bareOf(message);
    const items: { label: string; words: string; cut: boolean; mine: boolean }[] = [];
    let dropped = false;
    let cursor: string | null = null;
    try {
      for (let page = 0; page < REPLY_PAGES; page++) {
        const after = cursor;
        const replies = await watched(app, () =>
          apiOf(app).call("conversations.replies", {
            channel: message.channel,
            ts: message.root,
            latest: message.ts,
            inclusive: false,
            limit: REPLIES_MAX,
            ...(after !== null && { cursor: after }),
          }),
        );
        const listed = field(replies, "messages");
        for (const posted of Array.isArray(listed) ? listed : []) {
          const ts = textOf(field(posted, "ts"));
          if (ts === null || Number(ts) >= Number(message.ts)) continue;
          const subtype = field(posted, "subtype");
          if (subtype !== undefined && !CONTEXT_SUBTYPES.has(String(subtype))) continue;
          const raw = textOf(field(posted, "text")) ?? "";
          const shown = (slackMarkupShownText(raw)?.text ?? raw).trim();
          if (shown === "") continue;
          const cut = shown.length > TEXT_MAX;
          const words = cut ? shown.slice(0, TEXT_MAX).replace(/[\uD800-\uDBFF]$/u, "") : shown;
          const user = textOf(field(posted, "user"));
          if (user === app.botUserId) {
            for (const item of items) item.mine = false;
            items.push({ label: text.yourPost, words, cut, mine: false });
          } else if (field(posted, "bot_id") !== undefined || subtype === "bot_message") {
            const name = textOf(field(field(posted, "bot_profile"), "name"));
            items.push({
              label: text.botPost(shownName(name ?? undefined)),
              words,
              cut,
              mine: false,
            });
          } else if (user !== null) {
            const person = user === owner.userId ? null : store.person(app.botId, user);
            items.push({
              label:
                user === owner.userId
                  ? text.earlier(inlineUntrusted(owner.name || `<@${user}>`))
                  : person === null
                    ? text.noAccess(`<@${user}>`)
                    : text.earlier(inlineUntrusted(whoOf(person))),
              words,
              cut,
              mine: bare && user === message.user,
            });
          }
          if (items.length > CONTEXT_MAX) {
            items.shift();
            dropped = true;
          }
        }
        const next = textOf(field(field(replies, "response_metadata"), "next_cursor"));
        cursor = next === null || next === "" ? null : next;
        if (cursor === null) {
          if (field(replies, "has_more") === true) dropped = true;
          break;
        }
      }
      // Pages left unread may hold the bot's answer to what is shown, so
      // nothing shown counts as a request still open.
      if (cursor !== null) for (const item of items) item.mine = false;
    } catch (error) {
      if (revokedBy(error)) throw error;
      return { lines: [text.threadUnreadable], own: false, others: false, first: "" };
    }
    return {
      lines: [
        ...(dropped || cursor !== null ? [text.more] : []),
        ...items.flatMap((item) => [
          item.mine ? text.theirOwn : item.label,
          fenceQuotedText(item.words),
          ...(item.cut ? [text.cut(TEXT_MAX)] : []),
        ]),
      ],
      own: items.some((item) => item.mine),
      others: items.some((item) => !item.mine),
      first: items.find((item) => item.mine)?.words ?? items[0]?.words ?? "",
    };
  };

  // What Slack did not give, the sender hears about once (in a channel only
  // they see it) and the task reads about. Kept once sent for as long as the
  // message may come again; a notice Slack held back goes again with the
  // retry, and one Slack refuses for good leaves the rest of the message as it
  // is. True when the sender was told.
  const fileNotice = async (
    app: SlackApp,
    message: Incoming,
    key: string,
    language: string,
    notes: readonly FileNote[],
  ) => {
    const { channel, user } = message;
    const sent = inputHash(`slack-file-notice:${channel}:${message.ts}`);
    if (store.wasDelivered(sent, app.botId)) return true;
    const words = slackText[slackLanguage(language)];
    const line = notes.some((note) => note.kind === "too_large")
      ? words.fileTooLarge
      : words.fileFailed;
    try {
      await watched(app, () =>
        message.place === null
          ? apiOf(app).call("chat.postMessage", { channel, text: line })
          : apiOf(app).call("chat.postEphemeral", {
              channel,
              user,
              text: line,
              thread_ts: message.root,
            }),
      );
    } catch (error) {
      if (refused(error)) return false;
      throw error;
    }
    host.db.transaction(() => {
      store.noteInput(sent, app.botId, key, host.now(), false);
      store.delivered(sent, app.botId);
    })();
    return true;
  };

  // A message for the task: into the conversation's task while it is still
  // this bot's and open, otherwise into a new one. A person's text is theirs,
  // not the owner's: named as such and fenced. A task that starts partway
  // through a thread gets what came before in it.
  // True once the message is handed over.
  const forward = async (
    app: SlackApp,
    message: Incoming,
    person: Granted | null,
  ): Promise<boolean> => {
    const owner = app.owner!;
    const { channel, ts, place, words } = message;
    const inChannel = place !== null;
    const key = inChannel
      ? threadKey(app.botId, app.teamId, channel, message.root)
      : dmKey(app.botId, app.teamId, channel);
    const identity = messageId(channel, ts);
    if (store.wasDelivered(identity, app.botId)) return false;
    store.noteInput(identity, app.botId, key, host.now(), false);
    const language = person === null ? owner.language : person.language;
    const requester: InputRequester = person === null ? { owner: true } : { userId: person.userId };
    const notes =
      message.files.length === 0
        ? []
        : await fetchFiles(apiOf(app), (work) => watched(app, work), message.files);
    const files = notes.flatMap((note) => (note.kind === "attached" ? [note.file] : []));
    // A voice clip's text follows the typed words, as in Telegram, inside the
    // same fence and limit.
    const heard = new Map<ChatFile, string | null>();
    for (const note of notes)
      if (note.kind === "attached" && note.voice)
        heard.set(note.file, await host.transcribe(note.file));
    const said = [words, ...[...heard.values()].filter((line) => line !== null)]
      .filter((line) => line !== "")
      .join("\n");
    const cut = said.length > TEXT_MAX;
    const kept = cut ? said.slice(0, TEXT_MAX).replace(/[\uD800-\uDBFF]$/u, "") : said;
    const told =
      notes.length > files.length && (await fileNotice(app, message, key, language, notes));
    // Only files Slack did not give, and no words: nothing for a task.
    if (kept === "" && files.length === 0 && !message.mentioned) {
      store.delivered(identity, app.botId);
      return false;
    }
    const header =
      person === null
        ? inChannel
          ? text.fromOwnerInChannel(owner.name, place, channel, ts)
          : text.fromOwner(owner.name, channel, ts)
        : inChannel
          ? text.fromPersonInChannel(
              inlineUntrusted(whoOf(person)),
              person.kind,
              place,
              channel,
              ts,
            )
          : text.fromPerson(inlineUntrusted(whoOf(person)), person.kind, channel, ts);
    const body = kept === "" ? [] : [person === null ? kept : fenceQuotedText(kept)];
    const bare = bareOf(message);
    const zone = await zoneOf(app, message.user);
    const results = tasks.results({ botId: app.botId, key });
    const compose = (context: string[], note: string | null) =>
      [
        header,
        ...(zone === null || zone === tasks.timezone ? [] : [text.timezone(zone)]),
        ...context,
        ...body,
        ...(cut ? [text.cut(TEXT_MAX)] : []),
        ...notes.map((note) => fileLine(note, told, heard)),
        ...(results === null ? [] : [results.text]),
        ...(note === null ? [] : [note]),
      ].join("\n");
    const full = compose(
      [],
      bare
        ? text.bareMention
        : !inChannel
          ? null
          : message.mentioned
            ? text.mentioned
            : text.notMentioned,
    );
    const linked = store.conversation(key);
    // A person removed meanwhile gets no task: their DM stays unlinked. An app
    // stopped or reinstalled meanwhile hands nothing over, not even the owner's.
    const allowed = () => {
      const now = store.app(app.botId);
      if (now?.state !== "installed" || now.botToken !== app.botToken) return false;
      return person === null || store.granted(app.botId, person);
    };
    const stillLinked = () =>
      linked !== null &&
      host.botOfThread(linked.threadId) === app.botId &&
      store.conversation(key)?.threadId === linked.threadId;
    let sent = full;
    // The owner's own words and nothing quoted from others; a posted result
    // may quote anyone.
    const owned = person === null && !bare && results === null;
    const dmThread = !inChannel && message.root !== ts ? message.root : null;
    // What the task now holds and the message's claim are kept together, so a
    // stop between them cannot hand the message over again after a restart.
    const claimed = (keep: () => void) =>
      host.db.transaction(() => {
        keep();
        store.delivered(identity, app.botId);
      })();
    // A thread's task is shared: a person removed while it was looked up
    // gets nothing into it, and the thread keeps its task.
    const intoLinked = async () => {
      if (linked === null || !stillLinked() || !(await host.threadOpen(linked.threadId)))
        return "gone";
      if (!stillLinked()) return "gone";
      if (!allowed()) return "denied";
      const attached = files.length === 0 ? [] : await host.attachTo(linked.threadId, files);
      if (!stillLinked()) return "gone";
      if (!allowed()) return "denied";
      store.noteInput(inputHash(full), app.botId, key, host.now(), owned, requester, dmThread);
      await host.sendToThread(linked.threadId, full, attached);
      claimed(() => {
        store.touch(key, linked.threadId, host.now(), language);
        results?.handed();
      });
      return "sent";
    };
    const into = await intoLinked();
    if (into === "denied") return false;
    if (into === "gone") {
      if (linked !== null) store.unlink(key);
      if (!allowed()) return false;
      const before = inChannel && message.root !== ts ? await threadContext(app, message) : null;
      if (!allowed()) return false;
      if (before !== null) {
        const note = !bare
          ? message.mentioned
            ? text.mentioned
            : text.notMentioned
          : before.own
            ? text.earlierOwn
            : before.others
              ? text.othersOnly
              : text.bareMention;
        sent = compose(before.lines, note);
      }
      const alone = owned && (before === null || before.lines.length === 0);
      store.noteInput(inputHash(sent), app.botId, key, host.now(), alone, requester, dmThread);
      const named = [kept, before?.first ?? "", files[0]?.name ?? ""].find((each) => each !== "");
      const title = text.title((named ?? "").replace(/\s+/gu, " ").trim().slice(0, TITLE_MAX));
      const threadId = await host.startThread(app.botId, sent, title, files, allowed);
      if (threadId === null || !allowed()) {
        store.delivered(identity, app.botId);
        return false;
      }
      claimed(() => {
        store.link(
          {
            key,
            botId: app.botId,
            channel,
            threadId,
            threadTs: inChannel ? message.root : null,
            language,
          },
          host.now(),
        );
        results?.handed();
      });
    }
    // Orca's working sign: 👀 until the answer, then ✅.
    store.working(app.botId, inputHash(sent), channel, ts);
    await bestEffort(app, () =>
      apiOf(app).call("reactions.add", { channel, timestamp: ts, name: "eyes" }),
    );
    return true;
  };

  // At most once an hour per key; marked once it went, so a failed one goes again.
  const once = async (botId: string, key: string, work: () => Promise<void>) => {
    if (counted(botId, key) > 0) return;
    await work();
    count(botId, key);
  };

  const lookUp = async (app: SlackApp, user: string) =>
    personOf(
      await watched(app, () => apiOf(app).call("users.info", { user, include_locale: true })),
      user,
      app.teamId,
    );

  // Where a writer's clock is, for a reminder they ask for; a look that fails
  // leaves the message as it is.
  const zoneOf = async (app: SlackApp, user: string) => {
    const key = `${app.teamId}:${user}`;
    const known = zones.get(key);
    if (known !== undefined && host.now() - known.at < HOUR_MS) return known.zone;
    try {
      const zone = timezoneOf(
        await watched(app, () => apiOf(app).call("users.info", { user, include_locale: true })),
      );
      zones.set(key, { zone, at: host.now() });
      return zone;
    } catch {
      return known?.zone ?? null;
    }
  };

  // The bot's DM with someone, opened when it is not yet.
  const dmOf = async (app: SlackApp, user: string) => {
    const opened = await watched(app, () => apiOf(app).call("conversations.open", { users: user }));
    const channel = textOf(field(field(opened, "channel"), "id"));
    if (channel === null)
      throw new SlackApiError("conversations.open", null, "an answer without its channel");
    return channel;
  };

  // A person's DM reads in their language, the owner's in the owner's.
  const languageOfChannel = (app: SlackApp, channel: string) => {
    const person = store.personByChannel(app.botId, channel);
    return slackText[slackLanguage(person === null ? app.owner?.language : person.language)];
  };

  // A conversation reads in the language of whoever wrote to it last.
  const languageOf = (app: SlackApp, conversation: Conversation) =>
    conversation.language === null
      ? languageOfChannel(app, conversation.channel)
      : slackText[slackLanguage(conversation.language)];

  // A request's message, by where it was posted: a thread in its language.
  const languageOfPrompt = (app: SlackApp, prompt: SlackPrompt) => {
    const conversation = store.conversationOfThread(prompt.threadId, app.botId);
    return conversation !== null &&
      conversation.threadTs !== null &&
      conversation.channel === prompt.channel
      ? languageOf(app, conversation)
      : languageOfChannel(app, prompt.channel);
  };

  // Someone without access hears, once an hour, how to ask the owner: in
  // their DM, or only to them in a channel. A person whose request waits on
  // the owner or was declined lately gets no button.
  const onStranger = (app: SlackApp, user: string, channel: string) =>
    once(app.botId, `stranger:${user}`, async () => {
      const owner = app.owner!;
      const who = await lookUp(app, user);
      if (who === null) return;
      const hold = accessHold(store.accessRequest(app.botId, user), host.now());
      const note = strangerNote(
        owner.name,
        slackLanguage(who.language),
        hold === null || hold === "undelivered",
      );
      const post = { channel, text: note.text, blocks: note.blocks };
      await watched(app, () =>
        channel.startsWith("D")
          ? apiOf(app).call("chat.postMessage", post)
          : apiOf(app).call("chat.postEphemeral", { ...post, user }),
      );
    });

  // A person's own hourly limit: told once an hour, only to them.
  const overLimit = async (app: SlackApp, person: Granted, channel: string) => {
    const turns = `turn:${person.userId}`;
    if (counted(app.botId, turns) < PERSON_MESSAGES_PER_HOUR) return false;
    const line = slackText[slackLanguage(person.language)].overLimit;
    await once(app.botId, `limit:${person.userId}`, async () => {
      await watched(app, () =>
        channel.startsWith("D")
          ? apiOf(app).call("chat.postMessage", { channel, text: line })
          : apiOf(app).call("chat.postEphemeral", { channel, user: person.userId, text: line }),
      );
    });
    return true;
  };

  // "stop": the task of this conversation stops its turn. The owner may stop
  // any; anyone else only the open turn of this conversation that they alone
  // wrote, and only their own queued messages are dropped; they hear nothing
  // otherwise. Handled once, as a message is: marked at its outcome, so a
  // failed read retries the stop, and before the answer, a nicety whose
  // failure never repeats it.
  const stopFrom = async (
    app: SlackApp,
    message: Incoming,
    key: string,
    person: Granted | null,
  ) => {
    const language = slackText[slackLanguage((person ?? app.owner!).language)];
    const identity = messageId(message.channel, message.ts);
    const done = () => {
      store.noteInput(identity, app.botId, key, host.now(), false);
      store.delivered(identity, app.botId);
    };
    const reply = (line: string) =>
      bestEffort(app, () =>
        apiOf(app).call("chat.postMessage", {
          channel: message.channel,
          ...(message.place !== null && { thread_ts: message.root }),
          text: line,
        }),
      );
    const linked = store.conversation(key);
    const threadId =
      linked !== null && host.botOfThread(linked.threadId) === app.botId ? linked.threadId : null;
    if (threadId === null || !isRunning(await host.stops.status(threadId))) {
      done();
      await reply(language.nothingRunning);
      return;
    }
    const writerOf = async () => {
      if (person === null) return null;
      const turn = await turnWriter(threadId, app.botId, { open: true });
      return turn !== null &&
        turn.conversation.key === key &&
        "userId" in turn.requester &&
        turn.requester.userId === person.userId
        ? turn
        : null;
    };
    const turn = await writerOf();
    if (person !== null && turn === null) {
      done();
      return;
    }
    const allowed = async () => {
      const current = store.app(app.botId);
      if (current?.state !== "installed" || current.botToken !== app.botToken) return false;
      if (store.conversation(key)?.threadId !== threadId) return false;
      if (host.botOfThread(threadId) !== app.botId) return false;
      // A Slack app's owner changes only with a new install, and so its token.
      if (person === null) return true;
      const now = await writerOf();
      return (
        now !== null &&
        JSON.stringify(now.inputs) === JSON.stringify(turn!.inputs) &&
        store.granted(app.botId, person)
      );
    };
    const running = turn ?? (await answering(threadId, { ended: false }));
    const dropped = await stopTurn(
      host.stops,
      host.pluginId,
      threadId,
      (hash) => {
        if (store.conversationOfInput(hash, app.botId) !== key) return false;
        if (person === null) return true;
        const requester = store.requesterOfInput(hash, app.botId);
        return requester !== null && "userId" in requester && requester.userId === person.userId;
      },
      allowed,
    );
    done();
    if (dropped === null) return;
    await answered(app, [...(running?.inputs ?? []), ...dropped], false);
    await reply(language.stopped);
  };

  // Direct messages of the owner and of the people they let write, and
  // channel threads: a mention starts one, and once the bot is in a thread
  // later replies reach it without one, until it leaves. Anyone else who
  // writes to it hears how to ask.
  const onMessage = async (app: SlackApp, event: unknown, mention: boolean) => {
    const subtype = field(event, "subtype");
    if (subtype !== undefined && subtype !== "file_share") return;
    if (field(event, "bot_id") !== undefined) return;
    const user = textOf(field(event, "user"));
    const channel = textOf(field(event, "channel"));
    const ts = textOf(field(event, "ts"));
    if (user === null || channel === null || ts === null || app.owner === null) return;
    if (user === app.botUserId) return;
    const place = placeOf(field(event, "channel_type"), mention, channel);
    if (place === undefined) return;
    if (Number(ts) * 1000 < host.now() - (place === null ? STALE_DM_MS : STALE_CHANNEL_MS)) return;
    // The other event of a message already handed over changes nothing.
    if (handed(app, channel, ts)) return;
    // As Slack shows it: links as `text (url)`, mentions as names; the bot's
    // own mention says only that it is addressed.
    const raw = textOf(field(event, "text")) ?? "";
    const own = `<@${app.botUserId}(?:\\|[^>]*)?>`;
    const mentioned = place !== null && (mention || new RegExp(own, "u").test(raw));
    const cleaned = place === null ? raw : raw.replace(new RegExp(own, "gu"), " ");
    const words = (slackMarkupShownText(cleaned)?.text ?? cleaned).trim();
    const root = textOf(field(event, "thread_ts")) ?? ts;
    const files = filesOf(event);
    const message: Incoming = { user, channel, ts, root, place, words, files, mentioned };
    const empty = words === "" && files.length === 0;
    const bareWords = raw.replace(new RegExp(own, "gu"), " ");
    const stop =
      files.length === 0 &&
      STOP_WORD.test((slackMarkupShownText(bareWords)?.text ?? bareWords).trim());
    if (place !== null) return onChannel(app, message, stop);
    const key = dmKey(app.botId, app.teamId, channel);
    if (user === app.owner.userId) {
      if (stop) await stopFrom(app, message, key, null);
      else if (!empty) await forward(app, message, null);
      return;
    }
    const person = store.person(app.botId, user);
    // A stop from someone without access is left unanswered.
    if (person === null) return stop ? undefined : onStranger(app, user, channel);
    // Written before this grant (a delayed or resent delivery): it stays out.
    if (Number(ts) * 1000 < person.since) return;
    store.notePersonChannel(app.botId, user, channel);
    if (empty) return;
    if (stop) return stopFrom(app, message, key, person);
    if (await overLimit(app, person, channel)) return;
    if (await forward(app, message, person)) count(app.botId, `turn:${user}`);
  };

  const onChannel = async (app: SlackApp, message: Incoming, stop: boolean) => {
    const owner = app.owner!;
    const { user, channel, mentioned } = message;
    const key = threadKey(app.botId, app.teamId, channel, message.root);
    if (!mentioned && !store.following(app.botId, key)) return;
    if (!mentioned && message.words === "" && message.files.length === 0) return;
    if (stop && user === owner.userId) return stopFrom(app, message, key, null);
    if (user === owner.userId) {
      if (mentioned) store.follow(app.botId, key);
      await forward(app, message, null);
      return;
    }
    const person = store.person(app.botId, user);
    if (person === null) {
      // Only someone addressing the bot hears how to ask; another reply in
      // the thread is left to the next context the task gets.
      if (mentioned && !stop) await onStranger(app, user, channel);
      return;
    }
    if (Number(message.ts) * 1000 < person.since) return;
    if (stop) return stopFrom(app, message, key, person);
    if (mentioned) store.follow(app.botId, key);
    if (await overLimit(app, person, channel)) return;
    if (await forward(app, message, person)) count(app.botId, `turn:${user}`);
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

  // A person without access asks from the note in their own DM. Only a
  // request whose message Slack took is confirmed to them; one that did not
  // reach the owner goes again on the next press.
  const onAsk = async (
    app: SlackApp & { owner: NonNullable<SlackApp["owner"]> },
    body: unknown,
    user: string,
    channel: string,
    ts: string,
  ) => {
    const { owner } = app;
    // Only the person's own DM with the bot, or a note in a channel only they
    // saw: nobody else can press there.
    const shownToThem = field(field(body, "container"), "is_ephemeral") === true;
    if (user === owner.userId || (!channel.startsWith("D") && !shownToThem)) return;
    const tell = (line: string) =>
      bestEffort(app, () => apiOf(app).call("chat.postEphemeral", { channel, user, text: line }));
    const note = shownToThem ? null : withoutButtons(field(body, "message"));
    const takeOff = () =>
      note === null
        ? Promise.resolve()
        : bestEffort(app, () => apiOf(app).call("chat.update", { channel, ts, ...note }));
    const who = await lookUp(app, user);
    if (who === null) return;
    const theirs = slackLanguage(who.language);
    const language = slackText[theirs];
    if (store.person(app.botId, user) !== null) {
      await takeOff();
      return tell(language.closed);
    }
    const now = host.now();
    const hold = accessHold(store.accessRequest(app.botId, user), now);
    if (hold === "declined") {
      await takeOff();
      return tell(language.closed);
    }
    if (hold === "delivered") return tell(language.requestSent(owner.name));
    if (counted(app.botId, "access") >= ACCESS_REQUESTS_PER_HOUR) return tell(language.overLimit);
    // The owner's answer reaches them in their DM, never in a channel.
    const theirDm = channel.startsWith("D") ? channel : await dmOf(app, user);
    if (
      hold === null &&
      !store.requestAccess({
        id: randomBytes(8).toString("hex"),
        botId: app.botId,
        ownerUser: owner.userId,
        person: who,
        channel: theirDm,
        at: now,
      })
    )
      return tell(language.closed);
    const request = store.accessRequest(app.botId, user);
    if (request === null) return tell(language.closed);
    const ownerLanguage = slackLanguage(owner.language);
    const message = accessMessage(request, host.botName(app.botId), ownerLanguage);
    const sent = await watched(app, () =>
      apiOf(app).call<{ channel?: unknown; ts?: unknown }>("chat.postMessage", {
        channel: owner.userId,
        text: message.text,
        blocks: [...message.blocks, accessButtons(request.id, ownerLanguage)],
        unfurl_links: false,
        unfurl_media: false,
      }),
    );
    count(app.botId, "access");
    const ownerTs = textOf(sent.ts);
    const ownerChannel = textOf(sent.channel);
    if (
      ownerTs === null ||
      ownerChannel === null ||
      !store.deliveredAccess(request.id, { channel: ownerChannel, ts: ownerTs, ...message })
    )
      return;
    if (shownToThem) return tell(language.requestSent(owner.name));
    const asked = closedMessage(
      strangerNote(owner.name, theirs, false),
      language.requestSent(owner.name),
    );
    await bestEffort(app, () => apiOf(app).call("chat.update", { channel, ts, ...asked }));
  };

  // The owner answers a request on its own message, while it is open.
  const onDecide = async (
    app: SlackApp & { owner: NonNullable<SlackApp["owner"]> },
    body: unknown,
    at: { channel: string; ts: string },
    allow: boolean,
    id: string,
  ) => {
    const { owner } = app;
    const language = slackText[slackLanguage(owner.language)];
    const now = host.now();
    const request = allow
      ? store.grantAccess(app.botId, id, owner.userId, at, now)
      : store.declineAccess(app.botId, id, owner.userId, at, now);
    if (request === null) {
      const message = withoutButtons(field(body, "message"));
      if (message !== null)
        await bestEffort(app, () => apiOf(app).call("chat.update", { ...at, ...message }));
      await bestEffort(app, () =>
        apiOf(app).call("chat.postEphemeral", {
          channel: at.channel,
          user: owner.userId,
          text: language.closed,
        }),
      );
      return;
    }
    await closeMessage(
      app,
      { ...at, text: request.ownerText ?? "", blocks: request.ownerBlocks ?? [] },
      allow ? language.allowedBy(owner.name) : language.deniedBy(owner.name),
    );
    if (!allow) return;
    const theirs = slackText[slackLanguage(request.language)];
    await bestEffort(app, () =>
      apiOf(app).call("chat.postMessage", {
        channel: request.channel,
        text: theirs.accessGiven(owner.name),
      }),
    );
  };

  // A button answers the request in the task, once: an approval only for the
  // owner, a question also for the person in whose DM it was asked, or for
  // anyone with access in a channel thread.
  const onPress = async (app: SlackApp, body: unknown) => {
    const user = textOf(field(field(body, "user"), "id"));
    const actions = field(body, "actions");
    const action = (Array.isArray(actions) ? textOf(field(actions[0], "action_id")) : null) ?? "";
    const container = field(body, "container");
    const channel =
      textOf(field(field(body, "channel"), "id")) ?? textOf(field(container, "channel_id"));
    const ts =
      textOf(field(field(body, "message"), "ts")) ?? textOf(field(container, "message_ts"));
    if (user === null || channel === null || ts === null || app.owner === null) return;
    if (user === app.botUserId) return;
    const owned = { ...app, owner: app.owner };
    if (action === ASK) return onAsk(owned, body, user, channel, ts);
    const decide = DECIDE.exec(action);
    if (decide !== null) {
      if (user !== app.owner.userId) return;
      return onDecide(owned, body, { channel, ts }, decide[1] === "allow", decide[2]!);
    }
    const task = TASK_PRESS.exec(action);
    if (task !== null) {
      if (user !== app.owner.userId) return;
      const at = { chatId: channel, messageId: ts };
      if (await tasks.press("slack", app.botId, at, task[1] as CardAction, task[2]!)) return;
      const thread = textOf(field(field(body, "message"), "thread_ts"));
      await bestEffort(app, () =>
        apiOf(app).call("chat.postEphemeral", {
          channel,
          user,
          text: slackText[slackLanguage(owned.owner.language)].closed,
          ...(thread !== null && { thread_ts: thread }),
        }),
      );
      return;
    }
    const press = PRESS.exec(action);
    if (press === null) return;
    const owner = app.owner;
    const isOwner = user === owner.userId;
    const person = isOwner ? null : store.person(app.botId, user);
    if (!isOwner && person === null) return;
    const presser = person ?? owner;
    const language = slackText[slackLanguage(presser.language)];
    const prompt = store.prompt(press[1]!);
    const choice = prompt?.choices[Number(press[2])];
    if (
      prompt === null ||
      choice === undefined ||
      prompt.botId !== app.botId ||
      prompt.channel !== channel ||
      prompt.ts !== ts ||
      !(
        isOwner ||
        (choice.outcome === "chosen" &&
          (person!.channel === prompt.channel || !prompt.channel.startsWith("D")))
      ) ||
      host.botOfThread(prompt.threadId) !== app.botId ||
      !store.closePrompt(prompt.id)
    ) {
      await bestEffort(app, () =>
        apiOf(app).call("chat.postEphemeral", { channel, user, text: language.closed }),
      );
      return;
    }
    // An archived task takes no answer, even in bb's undo window. bb takes
    // the same answer again without a word: one given in 1ma is told so.
    const before = (await host.threadOpen(prompt.threadId).catch(() => false))
      ? await host.interactionStatus(prompt.threadId, prompt.interactionId).catch(() => "pending")
      : null;
    // A person removed during the lookup answers nothing; their buttons go.
    const gone = person !== null && (!store.granted(app.botId, person) || !store.prompt(prompt.id));
    if (gone || before !== "pending") {
      await closeMessage(
        app,
        prompt,
        !gone && answeredElsewhere(before) ? language.answeredIn1ma : language.closed,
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
        : choice.outcome === "allowedInTask"
          ? language.allowedInTaskBy(owner.name)
          : choice.outcome === "denied"
            ? language.deniedBy(owner.name)
            : language.chosenBy(choice.label, presser.name),
    );
  };

  // Slack's mention event has no channel type; the message event of the same
  // message, sent with it, has, and may be the one with its files. Once both
  // are kept the mention takes what it lacks.
  const typed = async (
    app: SlackApp,
    event: unknown,
    receivedAt: number,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const channel = textOf(field(event, "channel"));
    const ts = textOf(field(event, "ts"));
    const typeless = field(event, "channel_type") === undefined;
    const fileless = filesOf(event).length === 0;
    if ((!typeless && !fileless) || channel === null || ts === null) return event;
    let paired = store.pairedMessage(app.botId, channel, ts);
    const wait = receivedAt + MENTION_WAIT_MS - host.now();
    if (typeless && paired === null && wait > 0) {
      await host.sleep(wait, signal);
      paired = store.pairedMessage(app.botId, channel, ts);
    }
    if (paired === null) return event;
    return {
      ...(event as object),
      ...(typeless && { channel_type: paired.channelType }),
      ...(fileless && paired.files !== null && { files: paired.files }),
    };
  };

  // A message event without files takes those of its kept mention event, so
  // whichever of the two comes first carries them.
  const withMentionFiles = (app: SlackApp, event: unknown): unknown => {
    const channel = textOf(field(event, "channel"));
    const ts = textOf(field(event, "ts"));
    if (filesOf(event).length > 0 || channel === null || ts === null) return event;
    const files = store.pairedMentionFiles(app.botId, channel, ts);
    return files === null ? event : { ...(event as object), files };
  };

  const onEvent = async (
    botId: string,
    payload: string,
    receivedAt: number,
    signal: AbortSignal,
  ) => {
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
        await onMessage(app, withMentionFiles(app, event), false);
        return;
      case "app_mention":
        await onMessage(app, await typed(app, event, receivedAt, signal), true);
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
        await onEvent(botId, next.payload, next.receivedAt, signal);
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
    if (serving === null || serving.aborted || loops.has(botId) || host.intakePaused()) return;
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

  // Brings the connections in line with the stored pause. While they are
  // closed nothing is acknowledged, so Slack sends a message again for some
  // minutes.
  const applyIntake = () =>
    connectionChange(async () => {
      if (host.intakePaused()) await Promise.all([...loops.keys()].map(stopLoop));
      else for (const app of store.installed()) startLoop(app.botId);
    });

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
    const texts = requests.flatMap((request) =>
      request.groups.flatMap(([words]) => (words?.type === "text" ? [words.text ?? ""] : [])),
    );
    return {
      app: current,
      conversation,
      // The messages this turn took, by their inputs: only they are settled.
      inputs: texts.map(inputHash),
      // In a thread, when every message closed with the note that lets the bot
      // stay silent. A direct message is always answered.
      mayStayQuiet:
        conversation.threadTs !== null &&
        texts.every((each) => each.endsWith(`\n${text.notMentioned}`)),
    };
  };

  // A file the task made: to the conversation of its current turn when every
  // message of the turn is from one writer who still has access; a linked
  // task's other turns send none.
  const sendFile = async (
    app: SlackApp,
    channel: string,
    threadTs: string | null,
    file: OutFile,
    before = () => {},
  ) => {
    try {
      await watched(app, () =>
        apiOf(app).upload(
          {
            channel,
            threadTs,
            name: file.name,
            content: file.bytes,
            comment: file.caption === null ? null : redactLocalPaths(file.caption),
          },
          before,
        ),
      );
    } catch (error) {
      if (error instanceof SlackApiError)
        throw new BotsError("conflict", text.sendFailed(error.reason));
      throw error;
    }
  };
  // The task's current turn when every message of it is from one writer who
  // still has access; null otherwise.
  const turnWriter = async (threadId: string, botId: string, pick: TurnPick = { ended: false }) => {
    const turn = await answering(threadId, pick);
    if (turn === null) return null;
    const writers = new Set(
      turn.inputs.map((hash) => {
        const requester = store.requesterOfInput(hash, botId);
        return requester === null ? null : JSON.stringify(requester);
      }),
    );
    const [writer] = writers;
    if (writers.size !== 1 || writer == null) return null;
    const requester = JSON.parse(writer) as InputRequester;
    if (!("owner" in requester) && store.person(botId, requester.userId) === null) return null;
    return { ...turn, writer, requester };
  };

  const sendRefusal = (error: SlackApiError) =>
    new BotsError("conflict", text.sendFailed(error.reason));
  tasks.use(
    slackSchedules(host, store, {
      api: apiOf,
      watched,
      answering,
      deliver: (api, place, title, markdown, sends) =>
        deliver(api, place.chatId, markdown, place.threadTs, title, sends),
      refusal: sendRefusal,
      whoOf,
      failedLine: (app, { key, chatId }) => {
        const conversation = store.conversation(key);
        return (
          conversation === null ? languageOfChannel(app, chatId) : languageOf(app, conversation)
        ).taskFailed;
      },
    }),
  );

  const files: FileChannel = {
    name: "slack",
    async target(threadId, botId): Promise<FileTarget> {
      const app = store.app(botId);
      if (app === null) return { kind: "absent" };
      if (store.conversationOfThread(threadId, botId) === null) {
        const task = tasks.destination(threadId);
        if (task === undefined) return { kind: "unlinked" };
        if (task === null) return { kind: "refused" };
        if (task.channel !== "slack") return { kind: "unlinked" };
        const { key, chatId, threadTs } = task.place;
        return {
          kind: "chat",
          where: `slack:${key}:${app.botToken}`,
          send: (file) =>
            sendFile(app, chatId, threadTs, file, () => {
              if (tasks.destination(threadId) == null)
                throw new BotsError("forbidden", fileText.notThisTurn);
            }),
        };
      }
      const turn = await turnWriter(threadId, botId);
      if (turn === null) return { kind: "refused" };
      const { app: current, conversation, writer } = turn;
      return {
        kind: "chat",
        where: `slack:${conversation.key}:${writer}:${current.botToken}`,
        send: (file) => sendFile(current, conversation.channel, conversation.threadTs, file),
      };
    },
    toOwner(threadId, botId) {
      const app = store.app(botId);
      const owner = app?.owner;
      if (app?.state !== "installed" || !owner) return null;
      return {
        where: `owner:${owner.userId}:${app.botToken}`,
        send: async (file) => {
          let channel: string;
          try {
            channel = await dmOf(app, owner.userId);
          } catch (error) {
            if (error instanceof SlackApiError)
              throw new BotsError("conflict", text.sendFailed(error.reason));
            throw error;
          }
          // Opening the DM waited on Slack: the same installation, owner and
          // task still, or nothing is uploaded.
          const current = store.app(botId);
          if (
            current?.state !== "installed" ||
            current.botToken !== app.botToken ||
            current.owner?.userId !== owner.userId ||
            host.botOfThread(threadId) !== botId
          )
            throw new BotsError("conflict", fileText.notConnected("slack"));
          await sendFile(app, channel, null, file);
        },
      };
    },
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
        const language = languageOfPrompt(app, closed);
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
      const owner = app.owner!;
      // A person's conversation: its questions are asked there, anything for
      // the owner goes to the owner's DM saying where it came from.
      const person = store.personByChannel(app.botId, conversation.channel);
      const ownerLanguage = slackLanguage(owner.language);
      const first = chatPromptOf(request.payload, slackText[ownerLanguage]);
      if (first === null) return;
      const toOwner = first.forOwner || first.kind === "in1ma";
      const elsewhere = person !== null && toOwner ? person : null;
      const language = toOwner
        ? ownerLanguage
        : slackLanguage(conversation.language ?? person?.language ?? owner.language);
      const prompt =
        language === ownerLanguage ? first : chatPromptOf(request.payload, slackText[language])!;
      // Anything for the owner goes to the owner's DM by their user id, also
      // when the conversation's person was removed meanwhile, and never to a
      // channel; a question goes to the conversation, in its thread.
      const target = toOwner ? owner.userId : conversation.channel;
      const inThread = toOwner ? null : conversation.threadTs;
      const botName = host.botName(app.botId);
      const asked =
        prompt.kind === "buttons"
          ? promptMessage(prompt, botName, language)
          : in1maMessage(botName, await host.threadTitle(threadId), language);
      const message =
        elsewhere === null
          ? asked
          : closedMessage(asked, slackText[language].fromConversation(elsewhere.name));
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
          channel: target,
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
            channel: target,
            ...(inThread !== null && { thread_ts: inThread }),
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
        const channel = textOf(sent.channel) ?? target;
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

  const sayFailed = async ({
    app,
    conversation,
    inputs,
  }: NonNullable<Awaited<ReturnType<typeof answering>>>) => {
    await watched(app, () =>
      apiOf(app).call("chat.postMessage", {
        channel: conversation.channel,
        ...(conversation.threadTs !== null && { thread_ts: conversation.threadTs }),
        text: languageOf(app, conversation).taskFailed,
      }),
    );
    await answered(app, inputs, false);
  };

  const onIdle = (threadId: string, lastText: string | null) =>
    reported(threadId, async () => {
      await settle(threadId);
      if (lastText === null || lastText.trim() === "") return;
      const found = await answering(threadId, { ended: true });
      if (found === null) return;
      const { app, conversation, inputs, mayStayQuiet } = found;
      const answer = withoutQuiet(lastText);
      if (answer === null && mayStayQuiet) return answered(app, inputs, false);
      // Silence is no answer to someone who addressed the bot.
      if (answer === null) return sayFailed(found);
      await watched(app, () =>
        deliver(apiOf(app), conversation.channel, answer, conversation.threadTs),
      );
      await answered(app, inputs, true);
    });

  const onFailed = (threadId: string) =>
    reported(threadId, async () => {
      await settle(threadId);
      const found = await answering(threadId, { ended: false });
      if (found !== null) await sayFailed(found);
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
        await connectionChange(async () => {
          await stopLoop(botId);
          store.forget(botId);
          tasks.forget("slack", botId);
        });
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
        if (tasks.postsItself(ctx.threadId))
          throw new BotsError("conflict", agentText.routines.postedToChat);
        const app = store.app(botId);
        if (app === null) throw new BotsError("not_found", text.notConnected);
        if (app.state === "token_revoked") throw new BotsError("conflict", text.stopped);
        if (app.state !== "installed" || app.owner === null)
          throw new BotsError("conflict", text.notInstalled(app.state));
        if (counted(botId, "send") >= SENDS_PER_HOUR)
          throw new BotsError("conflict", text.overLimit);
        count(botId, "send");
        try {
          const channel = await dmOf(app, app.owner.userId);
          await watched(app, () => deliver(apiOf(app), channel, message));
        } catch (error) {
          if (error instanceof SlackApiError)
            throw new BotsError("conflict", text.sendFailed(error.reason));
          throw error;
        }
        return JSON.stringify({ sent: true });
      },
    }),
    tool({
      name: "bot_slack_leave_thread",
      description: text.tools.leaveThread,
      parameters: z.object({}),
      execute: async (_input, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        const conversation = store.conversationOfThread(ctx.threadId, botId);
        if (conversation?.threadTs == null) throw new BotsError("conflict", text.notInThread);
        store.mute(botId, conversation.key);
        return JSON.stringify({ left: true, next: text.leftThread });
      },
    }),
    tool({
      name: "bot_slack_people",
      description: text.tools.people,
      parameters: z.object({
        action: z.enum(["search", "list", "add", "remove"]),
        query: z.string().trim().min(1).max(80).optional(),
        user: z.string().regex(USER_ID).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      execute: async ({ action, query, user, offset = 0 }, ctx) => {
        const botId = host.requireBot(ctx.threadId);
        await ownerTurn(ctx.threadId, text.actions.people);
        const app = store.app(botId);
        if (app === null) throw new BotsError("not_found", text.notConnected);
        if (app.state === "token_revoked") throw new BotsError("conflict", text.stopped);
        if (app.state !== "installed" || app.owner === null)
          throw new BotsError("conflict", text.notInstalled(app.state));
        const owner = app.owner;
        const shown = (person: SlackPerson) => ({
          user: person.userId,
          name: inlineUntrusted(person.name),
          handle: inlineUntrusted(person.handle),
          kind: person.kind,
        });
        try {
          if (action === "list") {
            const page = store.people(botId, offset, LISTED_MAX);
            const people = page.people.map(shown);
            const after = offset + people.length;
            return JSON.stringify({
              people,
              ...(page.total === 0 && { next: text.noPeople }),
              ...(after < page.total && { next: text.morePeople(after, page.total) }),
            });
          }
          if (action === "search") {
            if (query === undefined) throw new BotsError("invalid", text.peopleNeedQuery);
            const wanted = query.toLocaleLowerCase();
            const found: SlackPerson[] = [];
            let cursor = "";
            let more = false;
            for (let page = 0; page < SEARCH_PAGES; page += 1) {
              const answer = await watched(app, () =>
                apiOf(app).call("users.list", {
                  limit: 200,
                  ...(cursor !== "" && { cursor }),
                }),
              );
              const members = field(answer, "members");
              for (const member of Array.isArray(members) ? members : []) {
                const id = textOf(field(member, "id"));
                if (id === null || id === owner.userId || id === app.botUserId) continue;
                const person = personOf({ user: member }, id, app.teamId);
                if (
                  person === null ||
                  ![person.name, person.handle].some((name) =>
                    name.toLocaleLowerCase().includes(wanted),
                  )
                )
                  continue;
                if (found.length === FOUND_MAX) more = true;
                else found.push(person);
              }
              cursor = textOf(field(field(answer, "response_metadata"), "next_cursor")) ?? "";
              if (cursor === "" || more) break;
            }
            const cut = more || cursor !== "";
            return JSON.stringify({
              found: found.map(shown),
              ...(found.length === 0 && !cut && { next: text.noneFound }),
              ...(cut && { next: text.searchCut }),
            });
          }
          if (user === undefined) throw new BotsError("invalid", text.peopleNeedUser);
          if (action === "add") {
            if (user === owner.userId || user === app.botUserId)
              throw new BotsError("invalid", text.notAPerson);
            const person = await lookUp(app, user);
            if (person === null) throw new BotsError("invalid", text.notAPerson);
            if (!store.addPerson(botId, owner.userId, person, host.now()))
              throw new BotsError("conflict", text.notAdded);
            return JSON.stringify({
              added: shown(person),
              next: text.added(
                inlineUntrusted(whoOf(person)),
                slackText[slackLanguage(owner.language)].disclosure,
              ),
            });
          }
          const removed = store.removePerson(botId, app.teamId, user);
          if (removed === null) throw new BotsError("not_found", text.notAPerson);
          tasks.forget("slack", botId, { requesterId: user });
          const closed = slackText[slackLanguage(removed.person.language)].closed;
          for (const prompt of removed.prompts) await closeMessage(app, prompt, closed);
          return JSON.stringify({
            removed: user,
            next: text.removedPerson(inlineUntrusted(whoOf(removed.person))),
          });
        } catch (error) {
          if (error instanceof SlackApiError)
            throw new BotsError("conflict", text.peopleFailed(error.reason));
          throw error;
        }
      },
    }),
  ];

  return {
    tools,
    files,
    serve,
    applyIntake,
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
            await closeMessage(app, prompt, languageOfChannel(app, prompt.channel).closed);
        }
      }),
  };
}
