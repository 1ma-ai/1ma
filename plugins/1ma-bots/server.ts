import { setImmediate } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import {
  cliCommand,
  defineCli,
  experimental_BbHttpError,
  experimental_joinHostPath,
  type BbPluginApi,
  type ExperimentalPluginRpcHandlerContext,
  type MessageDispatchHookContext,
  type PluginAgentConfigurationContext,
  type PluginAgentToolContext,
  type PluginAgentToolRegistrationBase,
  type PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { importInput, packageRpc, packageTool, packages, packagePolicy } from "./src/packages.js";
import { connectorKind } from "./src/outward/connectors.js";
import { provisionRpc, provisioningForms } from "./src/telegram/provision.js";
import {
  outwardAgentText,
  packageText,
  agentText,
  slackAgentText,
  strings,
  telegramAgentText,
} from "./strings.js";
import {
  botNameSchema,
  botRoleSchema,
  botsRpc,
  chatDefaultsSchema,
  createBotInput,
  RELEASED_READS,
  sectionNameSchema,
  tags,
  type Actor,
  type Assignment,
  type AssignInput,
  type BotDetail,
  type BotSummary,
  type ChatDefaults,
  type ChatStart,
  type CreateBotInput,
  type Cursor,
  type MoveThreadsInput,
  type MoveToTopInput,
  type SeenRow,
  type SeenThread,
  type UpdateBotInput,
  updateBotInput,
} from "./src/contract.js";
import { branchOf, keepsOpen } from "./src/branch.js";
import { BotsError } from "./src/errors.js";
import { coworkerProvider, isNewAppThread, mentionedCoworkers } from "./src/coworker-mention.js";
import { botInstructions } from "./src/instructions.js";
import { KEY_TOOLS, handoffStore, keyTools, type KeyHost } from "./src/integration-keys.js";
import { telegramApiBase, type Fetch } from "./src/telegram/api.js";
import { attachFiles, reusedUploads, type ChatFile } from "./src/chat/attach.js";
import { createTelegram, TELEGRAM_TOOLS } from "./src/telegram/service.js";
import { slackApiBase, slackClient, type SlackClient } from "./src/slack/client.js";
import { createSlack, SLACK_PATH, SLACK_TOOLS, slackAllowBase } from "./src/slack/service.js";
import { FILE_TOOLS, sendFileTool } from "./src/chat/send-file.js";
import { ChatLedger } from "./src/chat/ledger.js";
import { chatSchedules } from "./src/chat/schedules.js";
import type { StopHost } from "./src/chat/stop.js";
import { pluginInputsOf, turnRequests, TURN_EVENT_TYPES } from "./src/chat/turns.js";
import type { PromptResolution } from "./src/chat/prompts.js";
import {
  acceptDelivery,
  cancelLetters,
  dropSpend,
  letterTokens,
  resolveBot,
  routeLetter,
  waitingLetters,
  type LetterLimits,
  type WaitingLetter,
} from "./src/letters.js";
import {
  ARCHIVE_KEPT_DAYS,
  CHAIN_LETTERS_DEFAULT,
  CLI_ROWS_MAX,
  DAY_MS,
  FOUND_MAX,
  HOUR_MS,
  HOURLY_LETTERS_DEFAULT,
  INSTRUCTIONS_MAX,
  LETTER_MAX,
  MEMORY_MAX,
  PEERS_LISTED_MAX,
  RETENTION_BATCH,
  RETENTION_BUDGET_MS,
  RETENTION_DAYS_DEFAULT,
  THREAD_IDS_MAX,
} from "./src/limits.js";
import {
  appendFact,
  checkMemorySize,
  forgetFact,
  memoryChangeOf,
  memoryChangeSchema,
} from "./src/memory.js";
import { chatStart, rememberedEnvironment, WORKPLACE_PROVIDERS } from "./src/new-chat.js";
import { eventsOfRun, pickedNow, pruneEvents, signingKeyFiles } from "./src/routines/events.js";
import {
  gitHubApi,
  GitHubRefused,
  gitHubHooks,
  gitHubSignatureOf,
  spawnGh,
  type GhRunner,
} from "./src/routines/github.js";
import type { GitHubLeft } from "./src/routines/schedule.js";
import { createHookIntake, HOOKS_PATH } from "./src/routines/hooks.js";
import { routineKeys } from "./src/routines/keys.js";
import { eventMessage } from "./src/routines/payload.js";
import { readRetryHandoff } from "./src/routines/retry-handoff.js";
import {
  createRoutineScheduler,
  RoutineConfigurationError,
  type TaskRow,
} from "./src/routines/scheduler.js";
import {
  allRoutines,
  getRoutine,
  getRun,
  runOfLineage,
  pruneDeletedRuns,
  type Routine,
  routinesOf,
  type StartSettings,
} from "./src/routines/store.js";
import {
  coworkerRoutinesTool,
  eventsReport,
  leftLines,
  ROUTINE_TOOLS,
  routineActions,
  routineTools,
  unconfirmedFullAccess,
  type Via,
} from "./src/routines/tools.js";
import { ROUTINES_SHOWN_MAX, routineViews } from "./src/routines/views.js";
import {
  BotStore,
  INSTALLATION_OWNER,
  MIGRATIONS,
  broughtBack,
  childrenOf,
  sha256,
  type MemberRow,
} from "./src/store.js";

export const AUTO_COMPLETE_SCHEDULE = "auto-complete";
export const UPKEEP_SCHEDULE = "upkeep";
export const ARCHIVE_SCHEDULE = "archive-cleanup";
export const RECONCILE_SERVICE = "reconcile";
export const ROUTINES_SERVICE = "routines";
export const TELEGRAM_SERVICE = "telegram";
export const SLACK_SERVICE = "slack";
const PROBE_TIMEOUT_MS = 10_000;
const PROBE_MAX = 256;
const START_TOKEN = "startToken";
export const ROUTINE_RUN = "routineRunId";
const SPAWN_FIELDS = [
  "projectId",
  "providerId",
  "model",
  "reasoningLevel",
  "permissionMode",
  "serviceTier",
  "sessionOptions",
  "executionInputSources",
  "environment",
  "input",
  "sendAt",
] as const;
// How often a decision is read again when something it rests on changed meanwhile.
const DECISION_READS_MAX = 5;
// bb's limit of events in one call.
const EVENTS_MAX = 100;
// bb's own notice that a sub-thread was attached to a conversation or detached.
const OWNERSHIP_NOTICES: ReadonlySet<string | undefined> = new Set([
  "ownership-assigned",
  "ownership-removed",
  "ownership-batch",
]);
const TOOLS = [
  "bot_read",
  "bot_memory_update",
  "bot_update_identity",
  "bot_find",
  "bot_message",
  "bot_tasks",
  "bot_archive_task",
  "bot_restore_task",
  "bot_routines",
];
// How far up a task's links are followed to find a routine above it.
const LINEAGE_WALK_MAX = 50;

const positiveCount = (fallback: number) => z.number().int().min(1).max(1000).catch(fallback);

function startToken(metadata: PluginAgentConfigurationContext["pluginMetadata"]): string | null {
  const value = metadata[START_TOKEN];
  return typeof value === "string" ? value : null;
}

function actorOf(ctx: ExperimentalPluginRpcHandlerContext): Actor {
  const caller = ctx.experimental_caller;
  return caller.kind === "plugin"
    ? { kind: "plugin", id: caller.pluginId }
    : { kind: "owner", id: null };
}

function changedFields(input: Record<string, unknown>): string[] {
  return Object.keys(input).filter(
    (key) => key !== "botId" && key !== "expectedRevision" && input[key] !== undefined,
  );
}

type SpawnEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];
type HostWorkspace = Extract<SpawnEnvironment, { type: "host" }>["workspace"];

function pages(threadIds: readonly string[]): string[][] {
  return Array.from({ length: Math.ceil(threadIds.length / THREAD_IDS_MAX) }, (_, page) =>
    threadIds.slice(page * THREAD_IDS_MAX, (page + 1) * THREAD_IDS_MAX),
  );
}

function matching(bots: readonly BotSummary[], text: string): BotSummary[] {
  const wanted = text.trim().toLowerCase();
  return bots.filter((bot) =>
    [bot.name, bot.role, ...bot.capabilities].some((field) => field.toLowerCase().includes(wanted)),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const threadNotFoundSchema = z.object({ code: z.literal("thread_not_found") });

const isoOf = (ms: number) => new Date(ms).toISOString();

// When an archived thread is deleted: a month after its last change, which
// archiving itself is.
// bb archives a hidden fork with its source (1ma: only a real fork, not a
// hidden continuation that keeps a link to its source).
const isHiddenFork = (thread: { visibility: string; originKind: string | null }) =>
  thread.visibility === "hidden" && thread.originKind === "fork";

const deletedAfter = (row: { archivedAt: number | null; updatedAt: number }) =>
  Math.max(row.archivedAt ?? 0, row.updatedAt) + ARCHIVE_KEPT_DAYS * DAY_MS;

const untilAborted = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    signal.addEventListener("abort", () => resolve(), { once: true });
  });

const sleepUnlessAborted = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });

const PUSH_SENT = z.object({
  ok: z.literal(true),
  channels: z.array(z.enum(["web", "desktop", "mobile"])),
});

function defaultsFrom(request: Record<string, unknown>): ChatDefaults {
  // A conversation that joined an existing workplace leaves none to repeat.
  const environment = chatDefaultsSchema.shape.environment.unwrap().safeParse(request.environment);
  const parsed = chatDefaultsSchema.safeParse({
    projectId: typeof request.projectId === "string" ? request.projectId : null,
    providerId: request.providerId,
    model: request.model,
    reasoningLevel: request.reasoningLevel,
    serviceTier: request.serviceTier,
    permissionMode: request.permissionMode,
    environment: environment.success ? rememberedEnvironment(environment.data) : undefined,
  });
  return parsed.success ? parsed.data : { projectId: null };
}

// A folder or a branch is bb's host form, which resolves the project's folder
// on that machine.
// A start its caller withdrew before the task was created.
class Withdrawn extends Error {}

const HOST_WORKSPACES: Record<string, HostWorkspace | undefined> = {
  [WORKPLACE_PROVIDERS.folder]: { type: "unmanaged", path: null },
  [WORKPLACE_PROVIDERS.branch]: { type: "managed-worktree", baseBranch: { kind: "default" } },
};

export default function botsPlugin(
  bb: BbPluginApi,
  now: () => number = Date.now,
  sleep: (ms: number, signal?: AbortSignal) => Promise<void> = sleepUnlessAborted,
  gh: GhRunner = spawnGh(),
  telegramFetch: Fetch = (url, init) => fetch(url, init),
  slackClientOf: ((warn: (message: string) => void) => SlackClient) | null = null,
): void {
  const db = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);
  let releasedWatches = 0;
  const store = new BotStore(db, now, INSTALLATION_OWNER, (tags) => {
    if (releasedWatches > 0) bb.rpc.experimental_invalidateAll();
    else bb.rpc.experimental_invalidate(tags);
  });

  const templates = packages(store, now);
  const connectorForms = provisioningForms(() => bb.storage.experimental_directory(), "connector");
  const forms = provisioningForms(() => bb.storage.experimental_directory());
  const settings = bb.settings.define({
    autoCompleteHours: {
      type: "number",
      label: strings.settings.autoCompleteHours,
      description: strings.settings.autoCompleteHoursDescription,
      default: 0,
    },
    chainLetters: {
      type: "number",
      label: strings.settings.chainLetters,
      description: strings.settings.chainLettersDescription,
      default: CHAIN_LETTERS_DEFAULT,
    },
    hourlyLetters: {
      type: "number",
      label: strings.settings.hourlyLetters,
      description: strings.settings.hourlyLettersDescription,
      default: HOURLY_LETTERS_DEFAULT,
    },
    retentionDays: {
      type: "number",
      label: strings.settings.retentionDays,
      description: strings.settings.retentionDaysDescription,
      default: RETENTION_DAYS_DEFAULT,
    },
    pauseRoutines: {
      type: "boolean",
      label: strings.settings.pauseRoutines,
      description: strings.settings.pauseRoutinesDescription,
      default: false,
    },
  });

  const botOf = (
    threadId: string,
    metadata?: PluginAgentConfigurationContext["pluginMetadata"],
    sourceThreadId: string | null = null,
  ) => {
    const bound = store.botOfThread(threadId);
    if (bound !== null) return bound;
    const token = metadata ? startToken(metadata) : null;
    return token === null ? null : store.claimPendingStart(threadId, token, sourceThreadId);
  };

  const requireBot = (threadId: string): string => {
    const botId = botOf(threadId);
    if (botId === null) throw new BotsError("forbidden", agentText.notABot);
    return botId;
  };

  const showForWork = (threadId: string) => {
    const botId = store.botOfThread(threadId);
    if (botId !== null) store.setHidden(botId, false, { kind: "system", id: null });
  };

  // The names of everything a decision has read, as the store and the events
  // below name what changes.
  type Reads = Set<string>;

  // Acts on a reading nothing it rests on changed under: acting awaits nothing,
  // so no change fits between the comparison and the act. `changes` is what
  // changed since the decision was asked for. A request is refused when changes
  // do not stop; an event has nobody to refuse.
  const decide = async <T, R>(
    read: (reads: Reads) => Promise<T>,
    act: (value: T, changes: readonly string[]) => R | Promise<R>,
    readings = DECISION_READS_MAX,
  ): Promise<R> => {
    const changes = store.watch();
    try {
      for (let reading = 1; reading <= readings; reading += 1) {
        const from = changes.length;
        const reads: Reads = new Set();
        const value = await read(reads);
        if (!changes.slice(from).some((change) => reads.has(change))) return act(value, changes);
      }
    } finally {
      store.unwatch(changes);
    }
    throw new BotsError("conflict", agentText.keepsChanging);
  };

  // A thread that comes under another one, into its lifecycle or as its
  // hidden fork changes what that one takes along.
  const noteThread = (thread: {
    id: string;
    parentThreadId: string | null;
    lifecycleOwnerThreadId: string | null;
    sourceThreadId: string | null;
    visibility: string;
    originKind: string | null;
  }) =>
    store.noteChange(
      tags.thread(thread.id),
      ...[
        thread.parentThreadId,
        thread.lifecycleOwnerThreadId,
        isHiddenFork(thread) ? thread.sourceThreadId : null,
      ].flatMap((above) => (above === null ? [] : [childrenOf(above)])),
    );

  // What the readings below take from bb: where a conversation stands (archived,
  // deleted, its parent) and what keepsOpen looks at (status, question, queue).
  // Of the times of update bb tells only that the owner read a conversation. It
  // has no event for visibility, a pin, a failed queue, an answered question and
  // a start that is being prepared: those count from the next reading on.
  for (const event of [
    "thread.created",
    "thread.archived",
    "thread.unarchived",
    "thread.deleted",
    "experimental_thread.parentChanged",
    "thread.active",
    "thread.idle",
    "thread.failed",
    "interaction.pending",
    "experimental_thread.read",
  ] as const)
    bb.events.on(event, ({ thread }) => noteThread(thread));
  for (const event of ["message.queued", "message.dispatched", "message.cancelled"] as const)
    bb.events.on(event, ({ entry }) => store.noteChange(tags.thread(entry.threadId)));

  const instructionsOf = (bot: BotDetail) => {
    const instructions = botInstructions(bot, store.peers(bot, PEERS_LISTED_MAX));
    const notices = [telegram.notice(bot.id), slack.notice(bot.id)].filter(
      (notice) => notice !== null,
    );
    return [instructions, ...notices].join("\n\n");
  };

  type ThreadRow = Awaited<ReturnType<typeof bb.sdk.threads.list>>[number];

  const rowsOf = async (
    threadIds: readonly string[],
    filter: { archived?: boolean; includeHidden?: boolean },
  ) => {
    const rows = new Map<string, ThreadRow>();
    for (const page of pages(threadIds))
      for (const row of await bb.sdk.threads.list({
        threadIds: page,
        limit: page.length,
        ...filter,
      }))
        rows.set(row.id, row);
    return rows;
  };

  // The rows a bot's tree can show: not archived, deleted or hidden.
  const shownRows = (threadIds: readonly string[], reads: Reads) => {
    for (const id of threadIds) reads.add(tags.thread(id));
    return rowsOf(threadIds, { archived: false });
  };

  // Every bot's conversations, a page at a time.
  function* memberPages(options?: { open?: true }) {
    for (let after = ""; ;) {
      const page = store.memberPage(after, THREAD_IDS_MAX, options);
      if (page.length === 0) return;
      yield page;
      after = page.at(-1)!.threadId;
    }
  }

  const rowsOfMembers = (members: readonly MemberRow[]) =>
    rowsOf(
      members.map((member) => member.threadId),
      { includeHidden: true },
    );

  const membersIn = (threadIds: readonly string[], reads: Reads) => {
    const members = store.members(threadIds);
    for (const { botId } of members.values()) reads.add(tags.conversations(botId));
    return members;
  };

  const branchesOf = async (threadIds: readonly string[], reads: Reads = new Set()) => {
    for (const id of threadIds) reads.add(tags.thread(id));
    const chains = [];
    for (const page of pages(threadIds))
      chains.push(
        ...(await bb.sdk.threads.experimental_listAncestors({ threadIds: page })).threads,
      );
    const above = [...new Set(chains.flatMap((chain) => chain.ancestorIds))];
    const shown = await shownRows(above, reads);
    const members = membersIn([...threadIds, ...above], reads);
    return new Map(
      chains.map(({ threadId, ancestorIds }) => [
        threadId,
        branchOf(
          [threadId, ...ancestorIds],
          (id) => members.get(id)?.botId ?? null,
          (id) => shown.has(id),
        ),
      ]),
    );
  };

  // The bot's own conversations from this one up to its top in the bot's tree,
  // nearest first.
  const membersAbove = async (threadId: string, reads: Reads) =>
    ((await branchesOf([threadId], reads)).get(threadId)?.threadIds ?? []).filter(
      (id) => store.botOfThread(id) !== null,
    );

  // Everything shown under each of these conversations in its bot's tree: the
  // same branches as branchOf, walked down.
  const treesBelow = async (threadIds: readonly string[], decisionReads?: Reads) => {
    const reads = decisionReads ?? new Set<string>();
    const trees = [];
    for (const page of pages(threadIds))
      trees.push(
        ...(await bb.sdk.threads.experimental_listDescendants({ threadIds: page })).threads,
      );
    const inTrees = [...new Set(trees.flatMap((tree) => tree.descendantIds))];
    for (const id of [...threadIds, ...inTrees]) reads.add(childrenOf(id));
    for (const id of threadIds) reads.add(tags.thread(id));
    const rows = await shownRows(inTrees, reads);
    if (inTrees.length === 0 && decisionReads === undefined) return new Map<string, ThreadRow[]>();
    const members = membersIn([...threadIds, ...inTrees], reads);
    return new Map(
      trees.map(({ threadId, descendantIds }) => {
        const botId = members.get(threadId)?.botId;
        const inTree = new Set([threadId]);
        const below: ThreadRow[] = [];
        for (const id of descendantIds) {
          const row = rows.get(id);
          if (row === undefined || row.parentThreadId === null) continue;
          if (!inTree.has(row.parentThreadId)) continue;
          if ((members.get(id)?.botId ?? botId) !== botId) continue;
          inTree.add(id);
          below.push(row);
        }
        return [threadId, below] as const;
      }),
    );
  };

  // Which of these conversations something in their branch keeps open.
  const keptOpen = async (
    threadIds: readonly string[],
    rows: ReadonlyMap<string, ThreadRow>,
    reads: Reads,
  ): Promise<ReadonlySet<string>> => {
    const below = await treesBelow(threadIds, reads);
    return new Set(
      threadIds.filter((threadId) =>
        [rows.get(threadId), ...(below.get(threadId) ?? [])].some(
          (row) => row !== undefined && keepsOpen(row),
        ),
      ),
    );
  };

  // Where conversations stand in bb and in their bot's tree.
  const standingOf = async (threadIds: readonly string[], reads: Reads) => ({
    branches: await branchesOf(threadIds, reads),
    rows: await rowsOf(threadIds, {}),
  });
  type Standing = Awaited<ReturnType<typeof standingOf>>;

  const isMarked = (threadId: string) => store.completedAt(threadId) !== null;

  type SeenPlace = SeenThread["branch"][number];
  const isPlaceAsSeen = (botId: string, { threadId, assignment }: SeenPlace) =>
    isDeepStrictEqual(
      store.assignmentOf(threadId),
      assignment === null ? null : { botId, assignment },
    );

  // Whether a conversation stands where the window showed it: under the same
  // parent in bb and in the tree, and it and the ones above it in the same bot
  // since the same assignment, with the same marks.
  const isAsSeen = ({ rows, branches }: Standing, botId: string, seen: SeenThread) =>
    rows.get(seen.threadId)?.parentThreadId === seen.parentThreadId &&
    isDeepStrictEqual(branches.get(seen.threadId), {
      botId,
      threadIds: seen.branch.map(({ threadId }) => threadId),
    }) &&
    seen.branch.every(
      (place) => isPlaceAsSeen(botId, place) && place.completed === isMarked(place.threadId),
    );

  // The same and what keeps marked branches open.
  const drawnStandingOf = async (threadIds: readonly string[], reads: Reads) => {
    const standing = await standingOf(threadIds, reads);
    const marked = [...standing.branches.values()]
      .flatMap((branch) => branch?.threadIds ?? [])
      .filter(isMarked);
    const ids = [...new Set(marked)];
    return { ...standing, kept: await keptOpen(ids, await shownRows(ids, reads), reads) };
  };
  type DrawnStanding = Awaited<ReturnType<typeof drawnStandingOf>>;

  const isDrawnDone = ({ kept }: DrawnStanding, branch: SeenRow["branch"]) =>
    branch.some(({ threadId }) => isMarked(threadId) && !kept.has(threadId));

  const isDrawnAsSeen = (standing: DrawnStanding, botId: string, seen: SeenRow) =>
    isAsSeen(standing, botId, seen) && isDrawnDone(standing, seen.branch) === seen.shownDone;

  // Each bot's first open conversation at the top of its tree, in its order; the
  // first done one when all are done.
  const mainThreads = async (
    botIds: readonly string[],
    reading: Reads | "display" = new Set(),
    maxPages = Infinity,
  ) => {
    const reads = reading === "display" ? new Set<string>() : reading;
    for (const botId of botIds) reads.add(tags.conversations(botId));
    const mains = new Map<string, { threadId: string; open: boolean }>();
    let unread = botIds.map((botId) => ({ botId, after: null as Cursor | null }));
    for (let pageIndex = 0; unread.length > 0 && pageIndex < maxPages; pageIndex++) {
      const limit = Math.max(1, Math.floor(THREAD_IDS_MAX / unread.length));
      const read = unread.map(({ botId, after }) => {
        // In another order by now: read from its beginning.
        const isCurrent = after === null || after.order === store.orderRevision(botId);
        if (!isCurrent) mains.delete(botId);
        const page = { from: "first" as const, after: isCurrent ? after : null, limit };
        return { botId, ...store.threads(botId, page) };
      });
      const rows = await shownRows(
        read.flatMap((page) => page.threads.map((t) => t.threadId)),
        reads,
      );
      const shownIds = [...rows.keys()];
      let tops;
      let members;
      // Only the sidebar can use the parents as of the list. An assignment
      // may have disappeared while we waited for it.
      if (reading === "display" && [...rows.values()].every((row) => row.parentThreadId === null)) {
        members = membersIn(shownIds, reads);
        tops = members;
      } else {
        const branches = await branchesOf(shownIds, reads);
        tops = new Set(shownIds.filter((id) => branches.get(id)?.threadIds.length === 1));
        members = store.members([...tops]);
      }
      const topsOf = new Map(
        read.map(({ botId, threads }) => [
          botId,
          threads.map((t) => t.threadId).filter((id) => tops.has(id)),
        ]),
      );
      // Those marked done ahead of the first that is not: what is under the rest
      // decides nothing.
      const done = new Set(
        [...topsOf.values()].flatMap((ids) => {
          const unmarked = ids.findIndex((id) => !members.get(id)?.completed);
          return unmarked === -1 ? ids : ids.slice(0, unmarked);
        }),
      );
      const kept = await keptOpen([...done], rows, reads);
      const isOpen = (threadId: string) => !done.has(threadId) || kept.has(threadId);
      unread = read.flatMap(({ botId, next }) => {
        const ids = topsOf.get(botId)!;
        const open = ids.find(isOpen);
        if (open !== undefined) mains.set(botId, { threadId: open, open: true });
        else if (ids[0] !== undefined && !mains.has(botId))
          mains.set(botId, { threadId: ids[0], open: false });
        return open !== undefined || next === null ? [] : [{ botId, after: next }];
      });
    }
    return mains;
  };
  const mainThread = async (botId: string, reads: Reads = new Set()) =>
    (await mainThreads([botId], reads)).get(botId);

  const reopenBranch = async (threadId: string) => {
    store.reopen([threadId]);
    await decide(
      (reads) => membersAbove(threadId, reads),
      (above) => store.reopen(above),
      Infinity,
    );
  };

  // The bot's first conversation under this one in its tree, or at the top.
  const firstUnder = async (botId: string, parentThreadId: string | null, reads: Reads) => {
    reads.add(tags.conversations(botId));
    for (let after: Cursor | null = null; ;) {
      // In another order by now: read from its beginning.
      if (after !== null && after.order !== store.orderRevision(botId)) after = null;
      const { threads, next } = store.threads(botId, {
        from: "first",
        after,
        limit: THREAD_IDS_MAX,
      });
      const page = threads.map((member) => member.threadId);
      const branches = await branchesOf([...(await shownRows(page, reads)).keys()], reads);
      const first = page.find(
        (id) => branches.has(id) && (branches.get(id)?.threadIds[1] ?? null) === parentThreadId,
      );
      if (first !== undefined) return first;
      if (next === null) return null;
      after = next;
    }
  };

  // Puts conversations beside another one of the same bot, under its parent in
  // the bot's tree when the window showed that level, or inside another one: all
  // of it, or nothing.
  const moveThreads = ({ botId, sources, target, levelShown }: MoveThreadsInput) => {
    const { placement } = target;
    const beside = placement === "inside" ? null : { threadId: target.threadId, placement };
    const places = [...sources, target];
    const parentOf = (place: SeenRow) => place.branch[1]?.threadId ?? null;
    const parentThreadId = beside === null ? target.threadId : parentOf(target);
    const threadIds = sources.map((source) => source.threadId);
    const titleOf = (row: ThreadRow) => row.title ?? row.titleFallback ?? row.id;
    const requireSeen = (isSeen: (place: SeenRow) => boolean) => {
      if (!places.every(isSeen)) throw new BotsError("conflict", agentText.treeChanged);
    };
    return decide(
      (reads) => drawnStandingOf([...threadIds, target.threadId], reads),
      async (standing) => {
        const row = (threadId: string) => standing.rows.get(threadId)!;
        requireSeen(
          (place) =>
            isDrawnAsSeen(standing, botId, place) &&
            // bb lets an archived conversation go under another one.
            (row(place.threadId).archivedAt === null || (beside === null && place !== target)),
        );
        const isLevelShown = places.every(
          ({ branch }) =>
            branch.length === 1 ||
            isDrawnDone(standing, branch.slice(1)) === isDrawnDone(standing, branch),
        );
        if (beside !== null && levelShown !== isLevelShown)
          throw new BotsError("conflict", agentText.treeChanged);
        if (beside !== null) store.requireMovable(botId, threadIds, beside);
        const moves = sources.filter(
          (source) => (beside === null || levelShown) && parentOf(source) !== parentThreadId,
        );
        const outside = moves.find((source) => source.parentThreadId !== parentOf(source));
        if (outside !== undefined)
          throw new BotsError("invalid", agentText.outsideParent(titleOf(row(outside.threadId))));
        const started: ThreadRow[] = [];
        // A failed update may have been written all the same, so every row this
        // move touched is read again; what somebody else wrote since stays.
        const isBack = async (before: ThreadRow) => {
          const read = () => bb.sdk.threads.get({ threadId: before.id });
          let current = await read();
          if (current.parentThreadId === parentThreadId) {
            await bb.sdk.threads.update({
              threadId: before.id,
              parentThreadId: before.parentThreadId,
              ...(before.parentThreadId === null && { sectionId: current.sectionId }),
            });
            current = await read();
          }
          return (
            current.parentThreadId === before.parentThreadId &&
            current.sectionId === before.sectionId
          );
        };
        try {
          for (const source of moves) {
            const before = row(source.threadId);
            started.push(before);
            await bb.sdk.threads.update({
              threadId: before.id,
              parentThreadId,
              // Without it bb gives a conversation that leaves its parent the parent's section.
              ...(parentThreadId === null && { sectionId: before.sectionId }),
            });
          }
          if (beside !== null) {
            requireSeen(({ branch }) => isPlaceAsSeen(botId, branch[0]!));
            store.moveThreads(botId, threadIds, beside);
          }
        } catch (error) {
          const stuck: ThreadRow[] = [];
          for (const before of started.toReversed())
            if (!(await isBack(before).catch(() => false))) stuck.push(before);
          if (stuck.length === 0) throw error;
          throw new BotsError(
            "conflict",
            agentText.moveNotUndone(messageOf(error), stuck.map(titleOf)),
          );
        }
      },
    );
  };

  const moveToTop = ({ botId, thread }: MoveToTopInput) =>
    decide(
      async (reads) => ({
        standing: await drawnStandingOf([thread.threadId], reads),
        first: await firstUnder(botId, thread.branch[1]?.threadId ?? null, reads),
      }),
      ({ standing, first }) => {
        store.get(botId);
        if (
          !isDrawnAsSeen(standing, botId, thread) ||
          standing.rows.get(thread.threadId)!.archivedAt !== null
        )
          throw new BotsError("conflict", agentText.treeChanged);
        if (first === null || first === thread.threadId) return;
        store.moveThreads(botId, [thread.threadId], { threadId: first, placement: "before" });
      },
    );

  // The end of each bot's latest move, its undoing included; the next one waits for it.
  const moveEnds = new Map<string, Promise<void>>();
  const moveInTurn = async (botId: string, act: () => Promise<void>) => {
    const move = (moveEnds.get(botId) ?? Promise.resolve()).then(act);
    const end = move.catch(() => undefined);
    moveEnds.set(botId, end);
    await end;
    if (moveEnds.get(botId) === end) moveEnds.delete(botId);
    await move;
    return { ok: true as const };
  };

  bb.agents.configure((ctx) => {
    const botId = botOf(ctx.thread.id, ctx.pluginMetadata, ctx.thread.sourceThreadId);
    const setup = botId === null ? null : store.forAgent(botId);
    // The skill goes to every thread: a thread assigned while its session runs
    // keeps the skills it started with, and follows the handover note to it.
    if (setup === null)
      return { tools: [...ROUTINE_TOOLS, "bot_package"], skills: [agentText.skill] };
    const { bot, packageState } = setup;
    const policy = packagePolicy(packageState);
    if (policy)
      return {
        tools: policy.toolGrants,
        skills: [agentText.skill],
        instructions: instructionsOf(bot),
      };
    return {
      tools: [
        ...TOOLS,
        ...ROUTINE_TOOLS,
        ...KEY_TOOLS,
        ...TELEGRAM_TOOLS,
        ...SLACK_TOOLS,
        ...FILE_TOOLS,
      ],
      skills: [agentText.skill, agentText.integrationsSkill],
      instructions: instructionsOf(bot),
    };
  });

  // Every tool also runs from the terminal with `call`: a session started
  // before its thread joined a bot has none of the tools, and any agent
  // of any provider can run a command.
  const terminalTools = new Map<
    string,
    (input: unknown, ctx: PluginAgentToolContext) => Promise<string>
  >();
  const registerTool = <Schema extends z.ZodType>(
    tool: PluginAgentToolRegistrationBase & {
      parameters: Schema;
      execute(
        params: z.output<Schema>,
        ctx: PluginAgentToolContext,
        via: Via,
      ): PluginAgentToolResult | Promise<PluginAgentToolResult>;
    },
  ) => {
    const execute = (params: z.output<Schema>, ctx: PluginAgentToolContext, via: Via = "tool") => {
      // A session opened before reassignment or an upgrade may still offer an old tool.
      const botId = store.botOfThread(ctx.threadId);
      const policy = botId === null ? undefined : templates.policy(botId);
      if (policy && !policy.toolGrants.some((name) => name === tool.name))
        throw new BotsError("forbidden", packageText.denied);
      return tool.execute(params, ctx, via);
    };
    const call = async (input: unknown, ctx: PluginAgentToolContext) => {
      const parsed = tool.parameters.safeParse(input);
      if (!parsed.success) throw new BotsError("invalid", z.prettifyError(parsed.error));
      const result = await execute(parsed.data, ctx, "terminal");
      if (typeof result === "string") return result;
      const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : []));
      if (result.isError === true) throw new BotsError("invalid", text.join("\n"));
      return text.join("\n");
    };
    bb.agents.registerTool({ ...tool, execute: (params, ctx) => execute(params, ctx) });
    terminalTools.set(tool.name, call);
  };

  registerTool({
    name: "bot_read",
    description: agentText.tools.memoryRead,
    parameters: z.object({}),
    execute: (_input, ctx) => {
      const bot = store.get(requireBot(ctx.threadId));
      return JSON.stringify({
        id: bot.id,
        name: bot.name,
        role: bot.role,
        goal: bot.goal ?? "",
        instructions: bot.instructions,
        revision: bot.revision,
        memory: bot.memory,
        sha256: bot.memorySha256,
        characters: bot.memory.length,
        maxCharacters: MEMORY_MAX,
      });
    },
  });

  registerTool({
    name: "bot_memory_update",
    description: agentText.tools.memoryUpdate,
    parameters: memoryChangeSchema,
    execute: (input, ctx) => {
      const change = memoryChangeOf(input);
      const botId = requireBot(ctx.threadId);
      const bot = store.transaction(() => {
        const current = store.get(botId);
        let next: string;
        if (change.action === "append") next = appendFact(current.memory, change.fact);
        else if (change.action === "forget") next = forgetFact(current.memory, change.fact);
        else {
          checkMemorySize(change.content);
          next = change.content;
        }
        const expected =
          change.action === "overwrite" ? change.expectedSha256 : current.memorySha256;
        if (next === current.memory && change.action !== "overwrite") return current;
        const written = store.writeMemory(botId, next, expected);
        store.record({
          botId,
          kind: "memory.changed",
          actor: { kind: "agent", id: ctx.threadId },
          detail: { action: change.action, characters: written.memory.length },
        });
        return written;
      });
      return JSON.stringify({ sha256: sha256(bot.memory), characters: bot.memory.length });
    },
  });

  registerTool({
    name: "bot_update_identity",
    description: agentText.tools.identityUpdate,
    parameters: z.object({
      expectedRevision: z.number().int(),
      name: botNameSchema.optional(),
      role: botRoleSchema.optional(),
      instructions: z.string().max(INSTRUCTIONS_MAX).optional(),
    }),
    execute: (input, ctx) => {
      const botId = requireBot(ctx.threadId);
      const bot = store.transaction(() => {
        const updated = store.update({ botId, ...input });
        store.record({
          botId,
          kind: "bot.updated",
          actor: { kind: "agent", id: ctx.threadId },
          detail: { fields: changedFields(input) },
        });
        return updated;
      });
      return JSON.stringify({ revision: bot.revision });
    },
  });

  registerTool({
    name: "bot_find",
    description: agentText.tools.find,
    parameters: z.object({ query: z.string() }),
    execute: ({ query }, ctx) => {
      const bot = store.get(requireBot(ctx.threadId));
      const reach = bot.reach === null ? null : new Set(bot.reach);
      const found = matching(store.list(), query).filter(
        ({ id }) => id !== bot.id && (reach === null || reach.has(id)),
      );
      return JSON.stringify({
        bots: found
          .slice(0, FOUND_MAX)
          .map(({ id, name, role, capabilities }) => ({ id, name, role, capabilities })),
        total: found.length,
      });
    },
  });

  registerTool({
    name: "bot_message",
    description: agentText.tools.message,
    parameters: z.object({
      to: z.string().min(1),
      text: z.string().min(1).max(LETTER_MAX),
      threadId: z.string().optional(),
    }),
    execute: async (input, ctx) => {
      const agent = { kind: "agent" as const, id: ctx.threadId };
      let limits: LetterLimits;
      let route: ReturnType<typeof routeLetter>;
      try {
        const toBotId = resolveBot(store, input.to);
        const values = await settings.get();
        limits = {
          chainLetters: positiveCount(CHAIN_LETTERS_DEFAULT).parse(values.chainLetters),
          hourlyLetters: positiveCount(HOURLY_LETTERS_DEFAULT).parse(values.hourlyLetters),
        };
        const ownerTurn = await ownerTurnOf(ctx.threadId);
        const routeTo = (toThreadId: string | null) =>
          routeLetter(
            store,
            {
              fromThreadId: ctx.threadId,
              to: input.to,
              toBotId,
              toThreadId,
              now: now(),
              ownerTurn,
            },
            limits,
          );
        route = input.threadId
          ? routeTo(input.threadId)
          : await decide(
              (reads) => mainThread(toBotId, reads),
              (main) => routeTo(main?.threadId ?? null),
            );
      } catch (error) {
        const fromBotId = store.botOfThread(ctx.threadId);
        if (fromBotId !== null) {
          store.record({
            botId: fromBotId,
            kind: "letter.refused",
            actor: agent,
            detail: {
              to: input.to,
              reason: error instanceof Error ? error.message : String(error),
            },
          });
        }
        throw error;
      }
      store.record({
        botId: route.fromBotId,
        kind: "letter.sent",
        actor: agent,
        detail: {
          toBotId: route.toBotId,
          toThreadId: route.toThreadId,
          chainId: route.chainId,
          number: route.letterNumber,
        },
      });
      const from = store.get(route.fromBotId);
      const to = store.get(route.toBotId);
      let delivery: string;
      try {
        ({ delivery } = await bb.sdk.threads.send({
          threadId: route.toThreadId,
          senderThreadId: ctx.threadId,
          mode: "queue-if-active",
          input: [
            {
              type: "text",
              mentions: [],
              text: agentText.letter({
                fromName: from.name,
                fromBotId: from.id,
                fromThreadId: ctx.threadId,
                number: route.letterNumber,
                limit: limits.chainLetters,
                token: route.token,
                text: input.text,
              }),
            },
          ],
        }));
      } catch (error) {
        store.record({
          botId: route.fromBotId,
          kind: "letter.failed",
          actor: agent,
          detail: {
            toThreadId: route.toThreadId,
            reason: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
      if (delivery === "sent") {
        accepted({ threadId: route.toThreadId, texts: [`<<<letter ${route.token}`] });
      }
      return agentText.sent(to.name, route.toThreadId, route.letterNumber, limits.chainLetters);
    },
  });

  // A bot archives and restores only its own conversations: those bound
  // to it, with everything bb keeps under them. Another bot's thread
  // under one starts that bot's branch (bot-threads.ts), and bb would
  // take it along.
  const notOwnTree = (botId: string, threadId: string, below: readonly string[]) =>
    store.botOfThread(threadId) !== botId
      ? agentText.notOwnThread
      : below.some((id) => ![null, botId].includes(store.botOfThread(id)))
        ? agentText.othersThreadUnder
        : null;

  // Every thread under a conversation, archived and hidden ones too when asked:
  // what bringing it back can bring back with it.
  const allBelow = async (threadId: string, includeArchived = false) =>
    (
      await bb.sdk.threads.experimental_listDescendants({
        threadIds: [threadId],
        includeArchived,
        includeHidden: true,
      })
    ).threads[0]?.descendantIds ?? [];

  // Every thread bb has, archived and hidden ones too, in one read: pages
  // read one after another miss a row when a thread is deleted between them.
  // bb's list takes a page size but sets no upper bound on it.
  const allThreads = () =>
    bb.sdk.threads.list({ includeHidden: true, limit: Number.MAX_SAFE_INTEGER });

  // What bb takes along when it archives or deletes a thread, down the whole
  // chain: the threads under it and those whose lifecycle it owns (a
  // workflow's hidden agents); archiving takes its hidden forks too, but not
  // a hidden continuation, which only keeps a link to its source. No SDK
  // list gives this whole: experimental_listDescendants follows only the
  // first link and experimental_listCascade leaves hidden threads out.
  const takenAlong = (rows: readonly ThreadRow[], threadId: string, by: "archive" | "delete") => {
    const under = new Map<string, ThreadRow[]>();
    for (const row of rows) {
      const above = [row.parentThreadId, row.lifecycleOwnerThreadId];
      if (by === "archive" && isHiddenFork(row)) above.push(row.sourceThreadId);
      for (const id of new Set(above))
        if (id !== null) under.set(id, [...(under.get(id) ?? []), row]);
    }
    const taken = new Map<string, ThreadRow>();
    const reached = [threadId];
    for (const id of reached)
      for (const row of under.get(id) ?? [])
        if (row.id !== threadId && !taken.has(row.id)) {
          taken.set(row.id, row);
          reached.push(row.id);
        }
    return [...taken.values()];
  };

  registerTool({
    name: "bot_tasks",
    description: agentText.tools.threads,
    parameters: z.object({ archived: z.boolean().optional() }),
    execute: async ({ archived = false }, ctx) => {
      const botId = requireBot(ctx.threadId);
      const rows = [
        ...(await rowsOf(store.threadIdsOf(botId), { archived, includeHidden: true })).values(),
      ].toSorted((a, b) => b.updatedAt - a.updatedAt);
      const page = rows.slice(0, FOUND_MAX);
      const members = page.length > 1 ? store.members(page.map((row) => row.id)) : null;
      return JSON.stringify({
        threads: page.map((row) => ({
          threadId: row.id,
          title: row.title ?? row.titleFallback,
          status: row.status,
          done:
            members === null
              ? store.completedAt(row.id) !== null
              : (members.get(row.id)?.completed ?? false),
          updatedAt: isoOf(row.updatedAt),
          ...(row.archivedAt === null
            ? {}
            : { archivedAt: isoOf(row.archivedAt), deletedAfter: isoOf(deletedAfter(row)) }),
        })),
        total: rows.length,
      });
    },
  });

  registerTool({
    name: "bot_archive_task",
    description: agentText.tools.archive,
    parameters: z.object({ threadId: z.string().min(1).optional() }),
    execute: async (input, ctx) => {
      const botId = requireBot(ctx.threadId);
      const threadId = input.threadId ?? ctx.threadId;
      const archived = await decide(
        async (reads) => {
          const all = await allThreads();
          const below = takenAlong(all, threadId, "archive").filter(
            (row) => row.archivedAt === null,
          );
          const rows = new Map(
            [...all.filter((row) => row.id === threadId), ...below].map((row) => [row.id, row]),
          );
          for (const id of rows.keys()) reads.add(tags.thread(id)).add(childrenOf(id));
          return {
            refused: notOwnTree(
              botId,
              threadId,
              below.map((row) => row.id),
            ),
            rows,
          };
        },
        async ({ refused, rows }) => {
          const row = rows.get(threadId);
          if (refused !== null) throw new BotsError("forbidden", refused);
          if (row === undefined) throw new BotsError("not_found", agentText.noSuchThread);
          if (row.archivedAt !== null) return row;
          if (row.pinnedAt !== null) throw new BotsError("conflict", agentText.pinnedThread);
          const pinned = [...rows.values()].find((each) => each.pinnedAt !== null);
          if (pinned !== undefined) {
            throw new BotsError("conflict", agentText.pinnedBelow(pinned.id));
          }
          // The caller's own turn is running: it ends once the thread is archived.
          const busy = [...rows.values()].some((each) =>
            each.id === ctx.threadId
              ? each.hasPendingInteraction || each.queuedWork !== "none"
              : keepsOpen(each) || each.queuedWork !== "none",
          );
          if (busy) throw new BotsError("conflict", agentText.busyThread);
          await bb.sdk.threads.archive({ threadId });
          return { archivedAt: now(), updatedAt: now() };
        },
      );
      return agentText.archived(threadId, isoOf(deletedAfter(archived)));
    },
  });

  registerTool({
    name: "bot_restore_task",
    description: agentText.tools.restore,
    parameters: z.object({ threadId: z.string().min(1) }),
    execute: async ({ threadId }, ctx) => {
      const botId = requireBot(ctx.threadId);
      const below = await allBelow(threadId, true);
      const refused = notOwnTree(botId, threadId, below);
      if (refused !== null) throw new BotsError("forbidden", refused);
      const row = (await rowsOf([threadId], { includeHidden: true })).get(threadId);
      if (row === undefined) throw new BotsError("not_found", agentText.noSuchThread);
      if (row.archivedAt === null) return agentText.restored(threadId);
      // bb brings back only the thread itself. It archives the thread before
      // what is under it, so a thread under it archived earlier was archived
      // on its own and stays; the rest come back, parents before children.
      const archivedAt = row.archivedAt;
      const rows = await rowsOf(below, { archived: true, includeHidden: true });
      await bb.sdk.threads.unarchive({ threadId });
      for (const id of below)
        if ((rows.get(id)?.archivedAt ?? -Infinity) >= archivedAt)
          await bb.sdk.threads.unarchive({ threadId: id });
      return agentText.restored(threadId);
    },
  });

  // send() confirms immediate delivery; message.dispatched confirms a queued
  // letter, including “Send now”. The dispatch hook runs before bb's waits.
  // Claiming the token once keeps a repeat from showing a bot hidden again.
  const accepted = (args: { threadId: string; texts: readonly string[] }, at = now()) => {
    const tokens = letterTokens(args.texts);
    if (tokens.length === 0) return;
    store.transaction(() => {
      if (!acceptDelivery(store, args.threadId, tokens, false)) return;
      const botId = store.botOfThread(args.threadId);
      if (botId !== null && (store.hiddenAt(botId) ?? at) <= at) showForWork(args.threadId);
    });
  };

  type EventRow = Awaited<ReturnType<typeof bb.sdk.threads.events.list>>[number];
  const isTooLarge = (error: unknown) =>
    error instanceof Error && "code" in error && error.code === "event_data_too_large";

  // A conversation's events of these types, newest first. bb refuses a page whose
  // events are together over 8 MiB (a request carries its whole text), so the same
  // page is asked for shorter.
  async function* eventsOf(
    threadId: string,
    types: readonly [EventRow["type"], ...EventRow["type"][]],
  ): AsyncGenerator<EventRow, void> {
    let beforeSeq: string | undefined;
    for (let limit = EVENTS_MAX; ;) {
      let page: EventRow[];
      try {
        page = await bb.sdk.threads.events.list({
          threadId,
          types,
          order: "desc",
          limit: String(limit),
          beforeSeq,
        });
      } catch (error) {
        if (!isTooLarge(error) || limit === 1) throw error;
        limit = Math.ceil(limit / 2);
        continue;
      }
      yield* page;
      if (page.length < limit) return;
      beforeSeq = String(page.at(-1)!.seq);
      limit = Math.min(EVENTS_MAX, limit * 2);
    }
  }

  // A turn of the conversation itself: the provider reports the ones its tool
  // calls run inside it as turns too.
  const isOwnTurnStart = (row: EventRow) =>
    row.type === "turn/started" && row.data.parentToolCallId === undefined;
  type TurnRequest = Extract<EventRow, { type: "client/turn/requested" }>["data"];

  // The turn now running in a conversation, when the owner started it. Only the
  // provider's acceptance (turn/input/accepted, in the scope of the turn it
  // entered) ties a request bb recorded (client/turn/requested) to a turn:
  // turn/started names no request, and a request may wait while the provider
  // starts and ends a turn on its own (ACP reports agent output after a turn as
  // a new one). The first acceptance in a turn names the request that opened
  // it, if bb recorded that request before the turn started; later ones are
  // messages steered into it. A turn with no such acceptance the provider
  // started on its own: it continues the turn before it. A request nothing has
  // accepted yet is not a turn. bb reads a request stored before targets as
  // new-turn and stores no mark of its version, so a history from before
  // acceptances cannot be told from a request still waiting; its turns read as
  // ones the provider started on its own.
  const ownerTurnOf = async (threadId: string, ownerOnly = false): Promise<number | null> => {
    const firstAcceptedIn = new Map<string, string>();
    const recordedLater = new Set<string>();
    let opened: { seq: number; requestId: string } | null = null;
    for await (const row of eventsOf(threadId, [
      "turn/started",
      "turn/input/accepted",
      "client/turn/requested",
    ])) {
      if (row.type === "turn/input/accepted") {
        firstAcceptedIn.set(JSON.stringify(row.scope), row.data.clientRequestId);
      } else if (row.type === "client/turn/requested") {
        if (row.data.requestId === opened?.requestId) {
          // This plugin's own note about a new bot is not the owner writing.
          // Several queued messages sent together carry the first one's
          // origin, so a mixed dispatch never counts as the owner's.
          return row.data.initiator === "user" &&
            row.data.senderThreadId === null &&
            (row.data.inputGroups?.length ?? 1) <= 1 &&
            row.data.originPluginId !== bb.pluginId &&
            (!ownerOnly || row.data.originPluginId == null)
            ? opened.seq
            : null;
        }
        recordedLater.add(row.data.requestId);
      } else if (opened === null && isOwnTurnStart(row)) {
        const requestId = firstAcceptedIn.get(JSON.stringify(row.scope));
        if (requestId !== undefined && !recordedLater.has(requestId))
          opened = { seq: row.seq, requestId };
      }
    }
    return null;
  };

  // When the provider last took input into a conversation after `since`: a new
  // turn, or a message steered into the running one. Only its acceptance tells:
  // a request still waiting, or a turn the provider started with no request,
  // is no input. What bb's own notice about a sub-thread started does not
  // count, nor does a retry of that turn.
  const lastInputAfter = async (threadId: string, since: number): Promise<number | null> => {
    const events = eventsOf(threadId, ["turn/input/accepted", "client/turn/requested"]);
    const rows: EventRow[] = [];
    const rowAt = async (index: number) => {
      if (index === rows.length) {
        const older = await events.next();
        if (!older.done) rows.push(older.value);
      }
      return rows[index];
    };
    const requestOf = async (fits: (request: TurnRequest) => boolean) => {
      for (let index = 0; ; index += 1) {
        const row = await rowAt(index);
        if (row === undefined) return undefined;
        if (row.type === "client/turn/requested" && fits(row.data)) return row.data;
      }
    };
    for (let index = 0; ; index += 1) {
      const row = await rowAt(index);
      if (row === undefined || row.createdAt <= since) return null;
      if (row.type !== "turn/input/accepted") continue;
      let request: TurnRequest | undefined = await requestOf(
        ({ requestId }) => requestId === row.data.clientRequestId,
      );
      // Messages sent together are one request with the kind of the first, a
      // retry included. A retry sent alone runs the attempt before it again, or
      // asks to continue it once the provider took it, so it is what that
      // attempt is. Every attempt names the first request and its number.
      while (request?.inputGroups === undefined && request?.retryOfRequestId !== undefined) {
        const origin = request.retryOfRequestId;
        const previous = (request.retryAttempt ?? 2) - 1;
        request = await requestOf((asked) =>
          previous === 1
            ? asked.requestId === origin
            : asked.retryOfRequestId === origin && asked.retryAttempt === previous,
        );
      }
      const isNotice =
        request?.inputGroups === undefined && OWNERSHIP_NOTICES.has(request?.systemMessageKind);
      if (!isNotice) return row.createdAt;
    }
  };

  // Done is cleared by input the provider actually took after the mark, checked
  // when the conversation settles. bb marks a thread active while it still
  // prepares the request, and the provider may refuse it. Done covers the branch,
  // so work in a sub-thread clears the marks above it too.
  const reopenIfTurnStarted = async (threadId: string) => {
    await decide(
      async (reads) => {
        const done = (await membersAbove(threadId, reads)).flatMap((id) => {
          const at = store.completedAt(id);
          return at === null ? [] : [{ id, at }];
        });
        if (done.length === 0) return [];
        const inputAt = await lastInputAfter(threadId, Math.min(...done.map(({ at }) => at)));
        return done.filter(({ at }) => inputAt !== null && inputAt > at).map(({ id }) => id);
      },
      (threadIds) => store.reopen(threadIds),
      Infinity,
    );
  };
  const textsOf = (blocks: ReadonlyArray<{ type: string; text?: string }>) =>
    blocks.flatMap((block) =>
      block.type === "text" && block.text !== undefined ? [block.text] : [],
    );

  const inheritBot = async (
    thread: Pick<
      MessageDispatchHookContext["thread"],
      "id" | "sourceThreadId" | "visibility" | "originKind" | "originPluginId"
    >,
    // Asked again at the write; since when the conversation is the bot's then.
    joinedAt: () => number | null = now,
  ) => {
    const { sourceThreadId } = thread;
    if (
      sourceThreadId === null ||
      store.botOfThread(sourceThreadId) === null ||
      joinedAt() === null ||
      store.hasAssignmentDecision(thread.id) ||
      thread.visibility !== "visible" ||
      (thread.originKind === "fork" && thread.originPluginId === bb.pluginId)
    )
      return;
    await decide(
      (reads) => membersAbove(sourceThreadId, reads),
      (branch) => {
        const at = joinedAt();
        if (at !== null) store.bindContinuation(thread.id, sourceThreadId, branch, false, at);
      },
      Infinity,
    );
  };
  bb.ui.registerMentionProvider({
    id: coworkerProvider,
    label: strings.panelTitle,
    search: ({ query }) =>
      matching(store.list(), query)
        .filter((bot) => !bot.hidden)
        .slice(0, FOUND_MAX)
        .map((bot) => ({ id: bot.id, title: bot.name, subtitle: bot.role })),
    resolve: (id) => {
      const bot = store.find(id);
      if (!bot) throw new Error(strings.missingCoworker);
      return { context: strings.coworkerContext(bot.name, bot.role) };
    },
  });
  bb.events.on("thread.created", ({ thread }) => inheritBot(thread));
  bb.experimental_hooks.on("message.dispatch", async (ctx) => {
    const { thread } = ctx;
    if (isNewAppThread(ctx) && !store.hasAssignmentDecision(thread.id)) {
      const ids = mentionedCoworkers(ctx.input, bb.pluginId);
      if (ids.size > 1) return { action: "reject", message: strings.oneCoworker };
      const [id] = ids;
      if (id !== undefined) {
        if (!store.find(id)) return { action: "reject", message: strings.missingCoworker };
        await decide(
          async (reads) => (await mainThreads([id], reads, 1)).get(id),
          (main) =>
            store.bindNewConversation(thread.id, id, main?.open ? main.threadId : undefined),
        );
      }
    }
    try {
      if (thread.status === "pending") await inheritBot(thread);
    } catch (error) {
      bb.log.warn(`Could not assign a bot before dispatch for ${thread.id}: ${messageOf(error)}`);
    }
    return { action: "proceed" };
  });
  bb.events.on("message.dispatched", ({ entry }) =>
    accepted({ threadId: entry.threadId, texts: textsOf(entry.content) }),
  );
  bb.events.on("message.cancelled", ({ entry }) =>
    cancelLetters(store, entry.threadId, letterTokens(textsOf(entry.content))),
  );
  bb.events.on("thread.idle", ({ thread }) => reopenIfTurnStarted(thread.id));
  bb.events.on("thread.active", ({ thread }) => {
    showForWork(thread.id);
  });
  bb.events.on("interaction.pending", async ({ thread }) => {
    store.transaction(() => {
      showForWork(thread.id);
      store.reopen([thread.id]);
    });
    await reopenBranch(thread.id);
  });
  bb.events.on("thread.failed", ({ thread }) => reopenBranch(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    store.forgetThread(thread.id);
  });

  bb.background.schedule(AUTO_COMPLETE_SCHEDULE, "17 * * * *", async () => {
    const hours = z
      .number()
      .min(0)
      .catch(0)
      .parse((await settings.get()).autoCompleteHours);
    if (hours <= 0) return;
    const cutoff = now() - hours * HOUR_MS;
    const isQuiet = (row: ThreadRow) =>
      !row.hasPendingInteraction &&
      row.pinnedAt === null &&
      row.status === "idle" &&
      row.queuedWork === "none" &&
      row.updatedAt <= cutoff;
    for (const page of memberPages({ open: true })) {
      let quiet: typeof page;
      try {
        const rows = await rowsOfMembers(page);
        quiet = page.filter(({ threadId }) => rows.get(threadId) && isQuiet(rows.get(threadId)!));
        const mains = await mainThreads([...new Set(quiet.map((member) => member.botId))]);
        quiet = quiet.filter(({ botId, threadId }) => mains.get(botId)?.threadId !== threadId);
        const below = await treesBelow(quiet.map((member) => member.threadId));
        quiet = quiet.filter(({ threadId }) => (below.get(threadId) ?? []).every(isQuiet));
      } catch (error) {
        bb.log.warn(`auto-complete skipped ${page.length} tasks: ${messageOf(error)}`);
        continue;
      }
      for (const { threadId } of quiet) {
        try {
          await decide(
            async (reads) => {
              const owner = store.botOfThread(threadId);
              if (owner === null) return false;
              if (!((await treesBelow([threadId], reads)).get(threadId) ?? []).every(isQuiet))
                return false;
              if ((await bb.sdk.threads.interactions.list({ threadId })).length > 0) return false;
              const thread = await bb.sdk.threads.get({ threadId });
              if (thread.deletedAt !== null || thread.pinnedAt !== null) return false;
              if (thread.status !== "idle" || thread.queuedMessageCount > 0) return false;
              if (thread.updatedAt > cutoff) return false;
              return (await mainThread(owner, reads))?.threadId !== threadId;
            },
            (forgotten, changes) => {
              if (forgotten && !changes.includes(broughtBack(threadId))) store.complete(threadId);
            },
          );
        } catch (error) {
          bb.log.warn(`auto-complete skipped ${threadId}: ${messageOf(error)}`);
        }
      }
    }
  });

  // A bot's thread that stayed in the archive a month after its last
  // change is deleted for good with everything bb deletes with it, once all of
  // that is archived, past its own month and no other bot's: one brought
  // back and archived again keeps its month.
  bb.background.schedule(ARCHIVE_SCHEDULE, "37 * * * *", async () => {
    const expired = (row: ThreadRow | undefined) =>
      row !== undefined && row.archivedAt !== null && deletedAfter(row) <= now();
    const deletable = (all: readonly ThreadRow[], threadId: string) => {
      const botId = store.botOfThread(threadId);
      if (botId === null || !expired(all.find((row) => row.id === threadId)))
        return { taken: [], due: false };
      const taken = takenAlong(all, threadId, "delete");
      return {
        taken,
        due: taken.every(
          (row) => expired(row) && [null, botId].includes(store.botOfThread(row.id)),
        ),
      };
    };
    let all: ThreadRow[];
    try {
      all = await allThreads();
    } catch (error) {
      bb.log.warn(`archive cleanup skipped: ${messageOf(error)}`);
      return;
    }
    for (const page of memberPages())
      for (const { threadId } of page) {
        if (!deletable(all, threadId).due) continue;
        try {
          await decide(
            async (reads) => {
              const { taken, due } = deletable(await allThreads(), threadId);
              for (const id of [threadId, ...taken.map((row) => row.id)])
                reads.add(tags.thread(id)).add(childrenOf(id));
              return due;
            },
            async (due) => {
              if (due) await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: true });
            },
          );
        } catch (error) {
          bb.log.warn(`archive cleanup skipped ${threadId}: ${messageOf(error)}`);
        }
      }
  });

  const isDeleted = async (threadId: string) => {
    try {
      return (await bb.sdk.threads.get({ threadId })).deletedAt !== null;
    } catch (error) {
      if (threadNotFoundSchema.safeParse(error).success) return true;
      throw error;
    }
  };

  const workedSince = async (threadId: string, since: number) => {
    const [started] = await bb.sdk.threads.events.list({
      threadId,
      types: ["turn/started"],
      order: "desc",
      limit: "1",
    });
    if (started !== undefined && started.createdAt > since) return true;
    const pending = await bb.sdk.threads.interactions.list({ threadId });
    return pending.some((interaction) => interaction.createdAt > since);
  };

  // When bb took a waiting letter into a turn.
  const takenAt = async ({ threadId, token, createdAt }: WaitingLetter): Promise<number | null> => {
    for await (const row of eventsOf(threadId, ["client/turn/requested"])) {
      if (row.createdAt < createdAt) return null;
      if (row.type !== "client/turn/requested") continue;
      if (letterTokens(textsOf(row.data.input)).includes(token)) return row.createdAt;
    }
    return null;
  };

  // bb tells of a letter its queue gave to a turn and of one the owner removed
  // from the queue, but not while the plugin is not running, and of nothing else.
  // A task deleted while the plugin did not hear it: as on thread.deleted.
  const forgetGone = async (threadId: string) => {
    store.forgetThread(threadId);
    await telegram.forgetThread(threadId);
    slack.forgetThread(threadId);
  };

  // The queue leaves out what it is handing over right now, so a letter is gone
  // when it is neither there nor taken for an hour.
  let missingSince = new Map<string, number>();
  const reconcileLetters = async () => {
    let page = waitingLetters(store, "", THREAD_IDS_MAX);
    if (page.length === 0) return;
    const queued = new Set(
      (await bb.sdk.threads.queue.list()).flatMap((row) => letterTokens(textsOf(row.content))),
    );
    const missing = new Map<string, number>();
    for (; page.length > 0; page = waitingLetters(store, page.at(-1)!.token, THREAD_IDS_MAX))
      for (const letter of page) {
        const { token, threadId } = letter;
        if (queued.has(token)) continue;
        if (await isDeleted(threadId)) {
          await forgetGone(threadId);
          continue;
        }
        let at: number | null;
        try {
          at = await takenAt(letter);
        } catch (error) {
          // A request of this conversation alone is more than bb answers: the
          // letter stays as it is until a later look.
          if (!isTooLarge(error)) throw error;
          bb.log.warn(`letter ${token} not looked up in ${threadId}: ${messageOf(error)}`);
          const since = missingSince.get(token);
          if (since !== undefined) missing.set(token, since);
          continue;
        }
        const since = missingSince.get(token) ?? now();
        if (at !== null) accepted({ threadId, texts: [`<<<letter ${token}`] }, at);
        else if (now() - since >= HOUR_MS) cancelLetters(store, threadId, [token]);
        else missing.set(token, since);
      }
    missingSince = missing;
  };

  const forgetDeleted = async (
    threadIds: readonly string[],
    rows: ReadonlyMap<string, ThreadRow>,
  ) => {
    for (const threadId of threadIds)
      if (!rows.has(threadId) && (await isDeleted(threadId))) await forgetGone(threadId);
  };

  // Continuations, each after the one it continues: bb lists them in no order a
  // chain of them could be followed in.
  const reconcileContinuations = async (signal?: AbortSignal) => {
    // A chain needs an assigned source. Assignments may have changed during letter recovery.
    if (signal?.aborted || store.memberPage("", 1).length === 0) return;
    const continuations = new Map<string, ThreadRow & { sourceThreadId: string }>();
    for (let offset = 0; ; offset += THREAD_IDS_MAX) {
      if (signal?.aborted) return;
      const rows = await bb.sdk.threads.list({ archived: false, limit: THREAD_IDS_MAX, offset });
      for (const row of rows)
        if (row.sourceThreadId !== null)
          continuations.set(row.id, { ...row, sourceThreadId: row.sourceThreadId });
      if (rows.length < THREAD_IDS_MAX) break;
    }
    const settled = new Set<string>();
    for (const last of continuations.values()) {
      const chain = [];
      for (
        let row: typeof last | undefined = last;
        row !== undefined && !settled.has(row.id);
        row = continuations.get(row.sourceThreadId)
      ) {
        settled.add(row.id);
        chain.push(row);
      }
      for (const row of chain.toReversed())
        await inheritBot(row, () => {
          const sourceJoinedAt = store.boundAt(row.sourceThreadId);
          return sourceJoinedAt !== null && row.createdAt >= sourceJoinedAt ? row.createdAt : null;
        });
    }
  };

  // What the events above would have done, for those sent while the plugin was
  // not running.
  const reconcile = async (signal?: AbortSignal) => {
    for (const page of memberPages()) {
      if (signal?.aborted) return;
      const rows = await rowsOfMembers(page);
      await forgetDeleted(
        page.map((member) => member.threadId),
        rows,
      );
      const there = page.flatMap((member) => {
        const row = rows.get(member.threadId);
        return row === undefined ? [] : [{ ...member, row }];
      });
      for (const { threadId, botId, assignment, hiddenAt, row } of there)
        if (
          hiddenAt !== null &&
          row.updatedAt > hiddenAt &&
          (await workedSince(threadId, hiddenAt)) &&
          // Hidden again, or moved to another bot, after that work: so it stays.
          store.hiddenAt(botId) === hiddenAt &&
          isDeepStrictEqual(store.assignmentOf(threadId), { botId, assignment })
        )
          showForWork(threadId);
      const done = there.flatMap(({ completedAt, row }) =>
        completedAt === null ? [] : [{ completedAt, row }],
      );
      const below = await treesBelow(done.map(({ row }) => row.id));
      for (const { completedAt, row } of done)
        for (const thread of [row, ...(below.get(row.id) ?? [])]) {
          if (thread.hasPendingInteraction || thread.status === "error")
            await reopenBranch(thread.id);
          else if (thread.updatedAt > completedAt) await reopenIfTurnStarted(thread.id);
        }
    }
    for (
      let page = store.strayLinks("", THREAD_IDS_MAX);
      page.length > 0;
      page = store.strayLinks(page.at(-1)!, THREAD_IDS_MAX)
    ) {
      if (signal?.aborted) return;
      await forgetDeleted(page, await rowsOf(page, { includeHidden: true }));
    }
    try {
      await reconcileLetters();
    } finally {
      await reconcileContinuations(signal);
    }
  };

  const dropHistory = async (before: number) => {
    const until = now() + RETENTION_BUDGET_MS;
    while (store.dropHistory(before, RETENTION_BATCH) && now() < until) await setImmediate();
  };

  bb.background.service(RECONCILE_SERVICE, {
    start: async (signal) => {
      await reconcile(signal);
      await untilAborted(signal);
    },
  });

  bb.background.schedule(UPKEEP_SCHEDULE, "47 * * * *", async () => {
    const days = z
      .number()
      .int()
      .min(1)
      .catch(0)
      .parse((await settings.get()).retentionDays);
    if (days > 0) await dropHistory(now() - days * DAY_MS);
    dropSpend(store, now());
    await reconcile();
  });

  // The same rule as the Assign to bot menu, enforced where it is written: only
  // an existing, top-level, unarchived conversation joins a bot. Every refusal
  // comes before the write: the sidebar takes a refusal as proof that a dropped
  // conversation did not move.
  const assign = async (
    { threadId, botId, place }: AssignInput,
    seen: Assignment | null,
    actor: Actor,
  ) => {
    const { thread, assigned } = await decide(
      async (reads) => {
        reads.add(tags.thread(threadId));
        return await bb.sdk.threads.get({ threadId }).catch(() => null);
      },
      (thread) => {
        if (!isDeepStrictEqual(store.assignmentOf(threadId), seen))
          throw new BotsError("conflict", agentText.reassigned);
        if (botId !== null) {
          store.get(botId);
          if (thread === null || thread.deletedAt !== null)
            throw new BotsError("not_found", agentText.noSuchThread);
          if (thread.parentThreadId !== null || thread.archivedAt !== null)
            throw new BotsError("invalid", agentText.notAssignable);
        }
        const startedFromBot = store.transaction(() => {
          store.recordAssignmentDecision(threadId);
          // A Telegram conversation belongs to the bot whose bot carries
          // it; a task moved to another bot stops answering there.
          if (botId !== (seen?.botId ?? null)) {
            telegram.forgetThread(threadId);
            slack.forgetThread(threadId);
          }
          if (botId === null) {
            store.unbind(threadId);
            if (seen !== null) {
              store.record({
                botId: seen.botId,
                kind: "thread.unassigned",
                actor,
                detail: { threadId },
              });
            }
            return false;
          }
          const startedFromBot = store.members([threadId]).get(threadId)?.startedFromBot ?? false;
          store.bind(threadId, botId, { startedFromBot, place: place ?? "last" });
          store.record({ botId, kind: "thread.assigned", actor, detail: { threadId } });
          return startedFromBot;
        });
        return { thread, assigned: { botId, startedFromBot } };
      },
    );
    if (thread !== null && thread.status !== "pending" && botId !== (seen?.botId ?? null))
      await handOver(threadId, seen?.botId ?? null, botId);
    return assigned;
  };

  // A session keeps the instructions and tools it started with, so a thread
  // that has run is told in a message whom it works for from now on.
  const handOver = async (threadId: string, from: string | null, to: string | null) => {
    const bot = to === null ? null : store.get(to);
    const text =
      bot === null
        ? agentText.handedBack(store.find(from ?? "")?.name ?? "")
        : agentText.handover(bot, instructionsOf(bot));
    try {
      await bb.sdk.threads.send({
        threadId,
        mode: "queue-if-active",
        input: [{ type: "text", mentions: [], text }],
      });
    } catch (error) {
      bb.log.warn(`Could not tell ${threadId} about its bot: ${messageOf(error)}`);
    }
  };

  const setCompleted = (
    threadId: string,
    completed: boolean,
    requireSeen: (standing: Standing) => void,
  ) =>
    decide(
      async (reads) => ({
        below: completed ? ((await treesBelow([threadId], reads)).get(threadId) ?? []) : [],
        standing: await standingOf([threadId], reads),
      }),
      ({ below, standing }, changes) => {
        requireSeen(standing);
        const { rows, branches } = standing;
        if (completed) {
          const waits = [...below, ...rows.values()].some(
            (thread) =>
              thread.hasPendingInteraction ||
              thread.status === "error" ||
              thread.queuedWork === "failed",
          );
          if (waits) throw new BotsError("conflict", agentText.needsOwner);
          if (changes.includes(broughtBack(threadId)))
            throw new BotsError("conflict", agentText.broughtBack);
          store.complete(threadId);
        } else {
          store.reopen(branches.get(threadId)?.threadIds ?? []);
        }
        return { ok: true as const };
      },
    );

  // A failed create keeps its token: the thread may exist anyway, and its first
  // configure still claims it. Old tokens expire in addPendingStart.
  const startWith = async (
    token: string,
    create: (token: string) => Promise<{ id: string }>,
    sourceThreadId: string | null = null,
  ) => {
    const thread = await create(token);
    store.claimPendingStart(thread.id, token, sourceThreadId);
    return { threadId: thread.id };
  };

  // bb's own rule for a project's machine: its primary one when the project
  // has a folder there, otherwise the one the project's folder is on.
  const launchEnvironment = async (
    project: Awaited<ReturnType<typeof bb.sdk.projects.list>>[number],
    environment: BotDetail["start"]["environment"],
  ): Promise<SpawnEnvironment> => {
    if (environment === undefined) return { type: "project-default" };
    const { environmentProviderId, machine } = environment;
    const workspace = HOST_WORKSPACES[environmentProviderId];
    if (workspace === undefined || machine?.type === "new") return environment;
    if (project.kind === "personal") return { type: "project-default" };
    if (machine !== undefined) return { type: "host", hostId: machine.hostId, workspace };
    const { primaryHostId } = await bb.sdk.system.config();
    const source =
      project.sources.find((candidate) => candidate.hostId === primaryHostId) ??
      project.sources.find((candidate) => candidate.isDefault);
    if (source === undefined) {
      throw new BotsError("invalid", agentText.launch.noFolder(project.name));
    }
    return { type: "host", hostId: source.hostId, workspace };
  };

  const uploads = reusedUploads(() => Date.now());
  // Files a message brought from Telegram or Slack, and what the task hears
  // when 1ma refuses one.
  // `proceed` turning false while the files upload or the start is decided
  // starts nothing (Withdrawn): the sender may have lost access meanwhile.
  interface Inbound {
    files: readonly ChatFile[];
    refused: (name: string) => string;
    proceed?: () => boolean;
  }
  const attach = (projectId: string, { files, refused }: Inbound) =>
    attachFiles(
      uploads(projectId, async (file) =>
        bb.sdk.projects.attachments.upload({
          projectId,
          clientFile: file.bytes,
          filename: file.name,
          mimeType: file.mimeType,
        }),
      ),
      files,
      refused,
    );

  // Starts a conversation without a person: the bot's own fields, nothing
  // remembered as the owner's last choice. A routine brings its own start.
  const launch = async (
    botId: string,
    message: string | undefined,
    actor: Actor,
    routine?: { start: ChatStart; title: string; runId?: string },
    title = routine?.title,
    inbound?: Inbound,
  ) => {
    const bot = store.get(botId);
    const { projectId, environment, firstMessage, ...execution } = routine?.start ?? bot.start;
    const prompt = message ?? firstMessage;
    if (prompt === undefined) throw new BotsError("invalid", agentText.launch.noMessage(bot.name));
    const projects = await bb.sdk.projects.list({ includePersonal: true });
    const project = projects.find((candidate) =>
      projectId === undefined ? candidate.kind === "personal" : candidate.id === projectId,
    );
    if (project === undefined) {
      throw new BotsError("not_found", agentText.launch.noProject(bot.name));
    }
    const attached =
      inbound === undefined || inbound.files.length === 0 ? [] : await attach(project.id, inbound);
    const spawnArgs = {
      ...execution,
      projectId: project.id,
      environment: await launchEnvironment(project, environment),
      ...(attached.length === 0
        ? { prompt }
        : { input: [{ type: "text" as const, text: prompt, mentions: [] }, ...attached] }),
    };
    const token = await decide(
      (reads) => mainThread(botId, reads),
      (main) => store.addPendingStart(botId, main === undefined ? [] : [main.threadId]),
    );
    const started = await startWith(token, (startToken) => {
      if (inbound?.proceed?.() === false) throw new Withdrawn();
      return bb.sdk.threads.spawn({
        ...spawnArgs,
        ...(title !== undefined && { title }),
        pluginMetadata: {
          [START_TOKEN]: startToken,
          ...(routine?.runId !== undefined && { [ROUTINE_RUN]: routine.runId }),
        },
      });
    });
    store.record({ botId, kind: "thread.launched", actor, detail: started });
    return started;
  };

  const taskRow = (row: ThreadRow): TaskRow => ({
    threadId: row.id,
    status: row.status,
    hasPendingInteraction: row.hasPendingInteraction,
    queuedWork: row.queuedWork,
    archivedAt: row.archivedAt,
  });

  // A routine starts with the bot's New tasks settings alone: what the
  // owner picked last time is no setting for a task nobody watches start.
  const unattendedStart = (botId: string) => {
    const start = chatStart(store.get(botId).newChat, null);
    const missing = Object.entries({
      project: start.projectId,
      model: start.model,
      "permission mode": start.permissionMode,
    }).flatMap(([name, value]) => (value === undefined ? [name] : []));
    return { start, missing };
  };
  const routineStart = (botId: string): { start: ChatStart; settings: StartSettings } => {
    const { start, missing } = unattendedStart(botId);
    const { projectId, model, permissionMode } = start;
    if (projectId === undefined || model === undefined || permissionMode === undefined) {
      throw new RoutineConfigurationError(
        agentText.routines.notConfigured(store.get(botId).name, missing),
      );
    }
    return {
      start,
      settings: { projectId, providerId: start.providerId ?? null, model, permissionMode },
    };
  };
  const pausedAll = async () =>
    z
      .boolean()
      .catch(false)
      .parse((await settings.get()).pauseRoutines) || telegram.intakePaused();

  const routineKeyFiles = routineKeys(() => bb.storage.experimental_directory());
  const gitHub = gitHubHooks({
    store,
    now,
    keys: routineKeyFiles,
    api: gitHubApi(gh),
    warn: (message) => bb.log.warn(message),
    sleep,
  });
  const intake = createHookIntake({
    store,
    now,
    keys: routineKeyFiles,
    pausedAll,
    warn: (message) => bb.log.warn(message),
    pinged: (routineId) => gitHub.pinged(routineId),
  });
  bb.http.route("POST", HOOKS_PATH, (c) => intake(c.req.raw), { auth: "none" });
  bb.http.route("GET", HOOKS_PATH, (c) => intake(c.req.raw), { auth: "none" });

  const chatInputs = new ChatLedger(db);
  const chatTurn = async (threadId: string) =>
    chatInputs.anyChatInput(
      pluginInputsOf(
        await turnRequests(eventsOf(threadId, TURN_EVENT_TYPES), { ended: false }),
        bb.pluginId,
      ),
    );
  const chats = chatSchedules({
    store,
    now,
    policy: templates.policy,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    chatTurn,
    lastAnswer: async (threadId) => (await bb.sdk.threads.output({ threadId })).output,
    paused: () => telegram.intakePaused(),
    warn: (message) => bb.log.warn(message),
  });
  const routines = createRoutineScheduler({
    store,
    now,
    sleep,
    pausedAll,
    start: async (routine, runId) => {
      const { start, settings: startSettings } = routineStart(routine.botId);
      if (unconfirmedFullAccess(routine, startSettings))
        throw new RoutineConfigurationError(
          agentText.routines.fullAccessUnconfirmed,
          "full-access",
        );
      const message =
        routine.trigger.type === "event"
          ? eventMessage(routine.message, pickedNow(routine.trigger, eventsOfRun(store, runId)), {
              event: agentText.routines.event,
              noFields: agentText.routines.eventNoFields,
            })
          : [routine.message, chats.note(routine)].filter((part) => part !== null).join("\n\n");
      try {
        const { threadId } = await launch(
          routine.botId,
          message,
          { kind: "routine", id: routine.id },
          { start, title: routine.name, runId },
        );
        return { threadId, settings: startSettings };
      } catch (error) {
        if (error instanceof BotsError && error.code !== "conflict")
          throw new RoutineConfigurationError(error.message);
        throw error;
      }
    },
    findStarted: async (runId) => {
      for (let offset = 0; ; offset += THREAD_IDS_MAX) {
        const rows = await bb.sdk.threads.list({
          originPluginId: bb.pluginId,
          includeHidden: true,
          limit: THREAD_IDS_MAX,
          offset,
        });
        if (rows.length === 0) return null;
        const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({
          threadIds: rows.map((row) => row.id),
        });
        const found = threads.find(({ metadata }) => metadata[ROUTINE_RUN] === runId);
        if (found !== undefined) return found.threadId;
        if (rows.length < THREAD_IDS_MAX) return null;
      }
    },
    task: async (threadId) => {
      const row = (await rowsOf([threadId], { includeHidden: true })).get(threadId);
      if (row === undefined) return { row: null, below: [] };
      const below = (await treesBelow([threadId])).get(threadId) ?? [];
      return { row: taskRow(row), below: below.map(taskRow) };
    },
    stop: async (threadId) => {
      await bb.sdk.threads.stop({ threadId });
    },
    retryHandoff: (threadId, failedAt) => readRetryHandoff(bb, { threadId, failedAt, now: now() }),
    alert: async (alert) => {
      const policy = templates.policy(alert.botId);
      if (!policy) return;
      const zone = policy.routines[0]?.timezone;
      const timezone =
        policy.timezone ??
        (zone && policy.routines.every((routine) => routine.timezone === zone) ? zone : "UTC");
      await telegram.scheduleAlert(alert, timezone, policy.id === "team-assistant");
    },
    notify: async (push) => {
      await bb.sdk.plugins.callRpc({
        pluginId: "push-notifications",
        method: "notifications.send",
        input: push,
        outputSchema: PUSH_SENT,
      });
    },
    markDone: (threadId) => store.complete(threadId),
    answer: chats.answer,
    tellChats: () => void chats.deliver(),
    // Old events and runs go by time, and a key no event routine signs with goes.
    tidy: () => {
      pruneEvents(store, now());
      pruneDeletedRuns(store, now());
      routineKeyFiles.keepOnly(signingKeyFiles(store));
    },
    warn: (message) => bb.log.warn(message),
  });

  bb.events.on("thread.created", async ({ thread }) => {
    let runId: string | null = null;
    if (thread.originPluginId === bb.pluginId) {
      const metadata = await bb.sdk.threads.getPluginMetadata({ threadId: thread.id });
      const value = metadata[ROUTINE_RUN];
      runId = typeof value === "string" ? value : null;
    }
    routines.noteCreated(thread, runId);
  });
  bb.events.on("thread.active", ({ thread }) => routines.noteActive(thread.id));
  bb.events.on("turn.failed", ({ threadId, requestId }) =>
    routines.noteFailed(threadId, requestId),
  );
  bb.events.on("thread.failed", ({ thread }) => routines.noteFailed(thread.id, null));
  bb.events.on("thread.deleted", async ({ thread }) => {
    await routines.noteChange(thread.id);
    routines.forgetThread(thread.id);
  });
  for (const event of [
    "thread.idle",
    "thread.archived",
    "interaction.pending",
    "experimental_thread.events",
  ] as const)
    bb.events.on(event, ({ thread }) => routines.noteChange(thread.id));
  bb.background.service(ROUTINES_SERVICE, { start: (signal) => routines.serve(signal) });

  // The task and every task above it by bb's links; complete only when every
  // one of them was read.
  const linesUp = async (threadId: string) => {
    const seen = new Set([threadId]);
    const queue = [threadId];
    let complete = true;
    while (queue.length > 0) {
      if (seen.size >= LINEAGE_WALK_MAX) {
        complete = false;
        break;
      }
      const thread = await bb.sdk.threads.get({ threadId: queue.shift()! }).catch(() => null);
      if (thread === null) {
        complete = false;
        continue;
      }
      for (const above of [
        thread.parentThreadId,
        thread.lifecycleOwnerThreadId,
        thread.sourceThreadId,
      ])
        if (above !== null && !seen.has(above)) {
          seen.add(above);
          queue.push(above);
        }
    }
    return { ids: [...seen], complete };
  };

  // A routine marks the tasks it starts: the mark outlives the lineage rows an
  // older version deleted with the routine. Unknown counts as marked.
  const startedByRoutine = async (threadIds: string[]) => {
    try {
      const { threads } = await bb.sdk.threads.experimental_listPluginMetadata({ threadIds });
      return threads.some(({ metadata }) => typeof metadata[ROUTINE_RUN] === "string");
    } catch {
      return true;
    }
  };

  // Only the owner turns a routine on: in a turn they opened by writing
  // themselves, in a task no routine started, nor any task above it.
  const routineHost = {
    store,
    now,
    scheduler: routines,
    mayConfirm: async (threadId: string) => {
      if ((await ownerTurnOf(threadId, true)) === null) return false;
      const lines = await linesUp(threadId);
      return (
        lines.complete && !routines.inLineage(lines.ids) && !(await startedByRoutine(lines.ids))
      );
    },
    startSettings: (botId: string) => routineStart(botId).settings,
    projectName: async (projectId: string) =>
      (await bb.sdk.projects.list({ includePersonal: true })).find(
        (project) => project.id === projectId,
      )?.name ?? projectId,
    pausedAll,
    ask: (request: Parameters<typeof bb.ui.requestInput>[0], signal?: AbortSignal) =>
      bb.ui.requestInput(request, { ...(signal && { signal }) }),
    botOfThread: requireBot,
    keys: routineKeyFiles,
    github: gitHub,
    chats,
    warn: (message: string) => bb.log.warn(message),
  };
  for (const tool of [...routineTools(routineHost), coworkerRoutinesTool(routineHost)])
    registerTool(tool);

  const missing = (error: unknown) =>
    error instanceof experimental_BbHttpError && error.status === 404;
  // A queued message already sent on (409) or deleted (404) is not dropped again.
  const stops: StopHost = {
    status: async (threadId) =>
      (
        await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
          if (missing(error)) return null;
          throw error;
        })
      )?.status ?? null,
    stop: async (threadId) => (await bb.sdk.threads.stop({ threadId })).status,
    queued: async (threadId) =>
      (await bb.sdk.threads.queuedMessages.list({ threadId })).map((row) => {
        const [first] = row.content;
        return {
          id: row.id,
          originPluginId: row.originPluginId,
          text: first?.type === "text" ? first.text : null,
        };
      }),
    dropQueued: async (threadId, queuedMessageId) => {
      await bb.sdk.threads.queuedMessages
        .delete({ threadId, queuedMessageId })
        .catch((error: unknown) => {
          if (
            !(error instanceof experimental_BbHttpError) ||
            (error.status !== 404 && error.status !== 409)
          )
            throw error;
        });
    },
  };
  const keyHost: KeyHost = {
    botOfThread: requireBot,
    botName: (botId) => store.get(botId).name,
    botProject: (botId) => chatStart(store.get(botId).newChat, null).projectId ?? null,
    threadProject: async (threadId) => (await bb.sdk.threads.get({ threadId })).projectId,
    storage: async (threadId) => {
      const { hostId, storageRootPath } = await bb.sdk.threads.storageLocation({ threadId });
      return { hostId, root: storageRootPath };
    },
    joinPath: (rootPath, relativePath) => {
      const path = experimental_joinHostPath({ rootPath, relativePath });
      if (path === null) throw new Error(`cannot join ${relativePath} to the task's storage`);
      return path;
    },
    mayStore: routineHost.mayConfirm,
    readFile: async (file) => {
      try {
        const read = await bb.sdk.files.read(file);
        if (read.contentEncoding !== "utf8")
          throw new BotsError("invalid", agentText.keys.notFresh);
        return read.content;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    removeFile: async (file) => {
      try {
        await bb.sdk.files.remove(file);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
    listVariables: async (projectId) =>
      (await bb.sdk.projects.machineEnvironment({ projectId })).variables,
    setVariable: async (projectId, name, note, value) => {
      await bb.sdk.projects.setMachineEnvironmentVariable({ projectId, name, note, value });
    },
    removeVariable: async (projectId, name) => {
      await bb.sdk.projects.deleteMachineEnvironmentVariable({ projectId, name });
    },
  };
  const handoffs = handoffStore(db);
  for (const tool of keyTools(keyHost, handoffs)) registerTool(tool);

  // Requests a task waits on, answered from a chat's buttons.
  const interactions = {
    threadTitle: async (threadId: string) => (await bb.sdk.threads.get({ threadId })).title ?? "",
    resolveInteraction: async (
      threadId: string,
      interactionId: string,
      resolution: PromptResolution,
    ) => {
      await bb.sdk.threads.interactions.resolve({ threadId, interactionId, resolution });
    },
    interactionStatus: async (threadId: string, interactionId: string) => {
      const interaction = await bb.sdk.threads.interactions
        .get({ threadId, interactionId })
        .catch((error: unknown) => {
          if (missing(error)) return null;
          throw error;
        });
      return interaction?.status ?? null;
    },
  };
  // Through the voice service set up in 1ma; without one, the task gets the file alone.
  const transcribe = async (
    source: string,
    file: Pick<ChatFile, "bytes" | "mimeType">,
  ): Promise<string | null> => {
    try {
      const { text } = await bb.sdk.system.transcribeVoice({
        file: new Blob([file.bytes], { type: file.mimeType }),
      });
      return text.trim() === "" ? null : text.trim();
    } catch (error) {
      bb.log.warn(
        `A ${source} voice message was not turned into text: ${error instanceof Error ? error.message : String(error)}`,
      );
      return null;
    }
  };

  const telegram = createTelegram({
    company: { store, policy: templates.policy },
    schedules: chats,
    outward: {
      timezone: (botId, tool) => {
        const policy = templates.policy(botId);
        return policy?.approvalRules.outward === "requester-or-responsible" &&
          policy.toolGrants.includes(tool)
          ? (policy.timezone ?? null)
          : null;
      },
      routine: (threadId, botId) => {
        const id = runOfLineage(store, threadId);
        const run = id === null ? null : getRun(store, id);
        return (
          run?.threadId === threadId &&
          run.status === "running" &&
          getRoutine(store, run.routineId)?.botId === botId
        );
      },
    },
    allGroupMembers: (botId) => templates.policy(botId)?.allGroupMembers === true,
    db,
    pluginId: bb.pluginId,
    now,
    sleep,
    fetch: telegramFetch,
    apiBase: telegramApiBase(process.env.E2E_TELEGRAM_API_BASE, (message) => bb.log.warn(message)),
    warn: (message) => bb.log.warn(message),
    botOfThread: (threadId) => store.botOfThread(threadId),
    requireBot,
    botName: (botId) => store.get(botId).name,
    botRole: (botId) => store.get(botId).role,
    mayConfirm: routineHost.mayConfirm,
    storage: keyHost.storage,
    joinPath: keyHost.joinPath,
    readFile: keyHost.readFile,
    removeFile: keyHost.removeFile,
    handoffs,
    threadOpen: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
        if (missing(error)) return null;
        throw error;
      });
      return thread !== null && thread.deletedAt === null && thread.archivedAt === null;
    },
    attachTo: async (threadId, files) =>
      attach((await bb.sdk.threads.get({ threadId })).projectId, {
        files,
        refused: telegramAgentText.fileRefused,
      }),
    sendToThread: async (threadId, message, attached) => {
      await bb.sdk.threads.send({
        threadId,
        input: [{ type: "text", text: message, mentions: [] }, ...attached],
        mode: "queue-if-active",
      });
    },
    missingStart: (botId) => unattendedStart(botId).missing,
    // Nobody watches a Telegram task start, so it starts like a routine's.
    startThread: async (botId, message, title, files) => {
      const { start, missing } = unattendedStart(botId);
      if (missing.length > 0)
        throw new BotsError("invalid", telegramAgentText.notConfigured(missing));
      return (
        await launch(botId, message, { kind: "owner", id: null }, { start, title }, title, {
          files,
          refused: telegramAgentText.fileRefused,
        })
      ).threadId;
    },
    transcribe: (file) => transcribe("Telegram", file),
    turnRequests: (threadId, pick) => turnRequests(eventsOf(threadId, TURN_EVENT_TYPES), pick),
    stops,
    ...interactions,
  });
  for (const tool of telegram.tools) registerTool(tool);
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) =>
    telegram.onIdle(thread.id, lastAssistantText),
  );
  bb.events.on("thread.failed", ({ thread }) => telegram.onFailed(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => telegram.forgetThread(thread.id));
  bb.events.on("thread.active", ({ thread }) => telegram.onActive(thread.id));
  bb.events.on("interaction.pending", ({ thread, interaction }) =>
    telegram.onPending(thread.id, interaction),
  );
  bb.background.service(TELEGRAM_SERVICE, { start: (signal) => telegram.serve(signal) });

  const slackWarn = (message: string) => bb.log.warn(message);
  const slack = createSlack({
    db,
    schedules: chats,
    pluginId: bb.pluginId,
    now,
    sleep,
    client:
      slackClientOf?.(slackWarn) ??
      slackClient({
        apiBase: slackApiBase(process.env.E2E_SLACK_API_BASE, slackWarn),
        warn: slackWarn,
      }),
    intakePaused: () => telegram.intakePaused(),
    allowBase: slackAllowBase(process.env.E2E_SLACK_ALLOW_BASE, slackWarn),
    // No redirect is followed: the answer comes from this server or not at all.
    probe: async (url) => {
      try {
        const response = await fetch(url, {
          redirect: "error",
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        return response.ok ? (await response.text()).slice(0, PROBE_MAX) : null;
      } catch {
        return null;
      }
    },
    warn: slackWarn,
    botOfThread: (threadId) => store.botOfThread(threadId),
    requireBot,
    botName: (botId) => store.get(botId).name,
    botRole: (botId) => store.get(botId).role,
    mayConfirm: routineHost.mayConfirm,
    storage: keyHost.storage,
    joinPath: keyHost.joinPath,
    readFile: keyHost.readFile,
    removeFile: keyHost.removeFile,
    handoffs,
    transcribe: (file) => transcribe("Slack", file),
    threadOpen: async (threadId) => {
      const thread = await bb.sdk.threads.get({ threadId }).catch((error: unknown) => {
        if (missing(error)) return null;
        throw error;
      });
      return thread !== null && thread.deletedAt === null && thread.archivedAt === null;
    },
    attachTo: async (threadId, files) =>
      attach((await bb.sdk.threads.get({ threadId })).projectId, {
        files,
        refused: slackAgentText.fileRefused,
      }),
    sendToThread: async (threadId, message, attached) => {
      await bb.sdk.threads.send({
        threadId,
        input: [{ type: "text", text: message, mentions: [] }, ...attached],
        mode: "queue-if-active",
      });
    },
    missingStart: (botId) => unattendedStart(botId).missing,
    // Nobody watches a Slack task start, so it starts like a routine's.
    startThread: async (botId, message, title, files, proceed) => {
      const { start, missing } = unattendedStart(botId);
      if (missing.length > 0) throw new BotsError("invalid", slackAgentText.notConfigured(missing));
      try {
        return (
          await launch(botId, message, { kind: "owner", id: null }, { start, title }, title, {
            files,
            refused: slackAgentText.fileRefused,
            proceed,
          })
        ).threadId;
      } catch (error) {
        if (error instanceof Withdrawn) return null;
        throw error;
      }
    },
    turnRequests: (threadId, pick) => turnRequests(eventsOf(threadId, TURN_EVENT_TYPES), pick),
    stops,
    ...interactions,
  });
  for (const tool of slack.tools) registerTool(tool);
  registerTool(
    sendFileTool({
      channels: [telegram.files, slack.files],
      requireBot,
      chatTurn,
      filesThisHour: (botId) => chatInputs.filesThisHour(botId, now()),
      noteFile: (botId) => chatInputs.noteFile(botId, now()),
      folderOf: async (threadId, signal) => {
        const thread = await bb.sdk.threads.get({ threadId, ...(signal && { signal }) });
        if (thread.environmentId === null) return null;
        const environment = await bb.sdk.environments.get({
          environmentId: thread.environmentId,
          ...(signal && { signal }),
        });
        return environment.path === null
          ? null
          : { hostId: environment.hostId, root: environment.path };
      },
      read: (folder, path, signal) =>
        bb.sdk.files.read({
          hostId: folder.hostId,
          path,
          rootPath: folder.root,
          ...(signal && { signal }),
        }),
    }),
  );
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) =>
    slack.onIdle(thread.id, lastAssistantText),
  );
  bb.events.on("thread.failed", ({ thread }) => slack.onFailed(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => slack.forgetThread(thread.id));
  bb.events.on("thread.active", ({ thread }) => slack.onActive(thread.id));
  bb.events.on("interaction.pending", ({ thread, interaction }) =>
    slack.onPending(thread.id, interaction),
  );
  bb.http.route("GET", SLACK_PATH, (c) => slack.allow(c.req.raw), { auth: "none" });
  bb.background.service(SLACK_SERVICE, { start: (signal) => slack.serve(signal) });
  const ownerRoutines = routineActions(routineHost);
  const views = async () =>
    routineViews(
      store,
      (runId) => routines.taskStateOf(runId),
      new Map(
        (await bb.sdk.projects.list({ includePersonal: true })).map((project) => [
          project.id,
          project.name,
        ]),
      ),
      now(),
    );
  // The owner's pages act for the owner; another plugin does not.
  const asOwner = (ctx: ExperimentalPluginRpcHandlerContext) => {
    if (actorOf(ctx).kind !== "owner") throw new BotsError("forbidden", strings.routines.ownerOnly);
  };

  const create = (input: CreateBotInput, actor: Actor) =>
    store.transaction(() => {
      const created = store.create(input);
      store.record({ botId: created.id, kind: "bot.created", actor });
      return created;
    });

  const update = (input: UpdateBotInput, actor: Actor) => {
    if (input.memory !== undefined) checkMemorySize(input.memory);
    return store.transaction(() => {
      const updated = store.update(input);
      store.record({
        botId: input.botId,
        kind: "bot.updated",
        actor,
        detail: { fields: changedFields(input) },
      });
      return updated;
    });
  };

  const prepareTelegram = (botId: string) => {
    store.get(botId);
    return forms.prepare(botId);
  };
  const provisionTelegram = (botId: string, ticket: string) =>
    telegram.provision(botId, forms.take(botId, ticket));
  const serverRpc = { ...botsRpc, ...packageRpc, ...provisionRpc };
  bb.rpc.register(serverRpc, {
    "bots.v2.importPackage": (input, ctx) => {
      asOwner(ctx);
      return templates.install(input, actorOf(ctx));
    },
    "bots.v2.exportPackage": ({ botId }, ctx) => {
      asOwner(ctx);
      return templates.exportPackage(botId);
    },
    "bots.v2.telegramHealth": (_input, ctx) => {
      asOwner(ctx);
      return telegram.health();
    },
    "bots.v2.setIntake": async ({ paused }, ctx) => {
      asOwner(ctx);
      const intake = await telegram.setIntake(paused);
      await slack.applyIntake();
      return intake;
    },
    "bots.v2.telegramReenroll": ({ botId, ticket }, ctx) => {
      asOwner(ctx);
      return telegram.reenroll(botId, forms.take(botId, ticket));
    },
    "bots.v2.telegramPrepare": ({ botId }, ctx) => {
      asOwner(ctx);
      return prepareTelegram(botId);
    },
    "bots.v2.telegramProvision": ({ botId, ticket }, ctx) => {
      asOwner(ctx);
      return provisionTelegram(botId, ticket);
    },
    "bots.v2.telegramOwner": ({ botId }, ctx) => {
      asOwner(ctx);
      return telegram.enrolledOwner(botId);
    },
    "bots.v2.telegramCode": ({ botId }, ctx) => {
      asOwner(ctx);
      return { pairCode: telegram.enrollmentCode(botId) };
    },
    "bots.v1.list": () => ({ bots: store.released() }),
    "bots.v1.forThread": ({ threadId }) => {
      const botId = store.botOfThread(threadId);
      if (botId === null) return null;
      return { botId, capabilities: store.get(botId).capabilities };
    },
    "bots.v1.get": ({ botId }) => store.releasedDetail(botId),
    "bots.v2.list": () => ({ bots: store.list(), sections: store.sections() }),
    "bots.v2.forThreads": ({ keys }) => {
      const members = store.members(keys);
      return Object.fromEntries(keys.map((key) => [key, members.get(key) ?? null]));
    },
    "bots.v2.threads": ({ botId, from, after, limit }) => {
      store.get(botId);
      return store.threads(botId, {
        from: from ?? "first",
        after: after ?? null,
        limit: limit ?? THREAD_IDS_MAX,
      });
    },
    "bots.v2.get": ({ botId }) => store.get(botId),
    "bots.v2.instructions": ({ botId }) => ({ text: instructionsOf(store.get(botId)) }),
    "bots.v1.create": (input, ctx) => store.releasedDetail(create(input, actorOf(ctx)).id),
    "bots.v1.update": (input, ctx) => store.releasedDetail(update(input, actorOf(ctx)).id),
    "bots.v2.create": (input, ctx) => create(input, actorOf(ctx)),
    "bots.v2.update": (input, ctx) => update(input, actorOf(ctx)),
    "bots.v1.remove": async ({ botId }, ctx) => {
      const gitHubOnes = routinesOf(store, botId).flatMap((routine) => {
        const signature = gitHubSignatureOf(routine);
        return signature === null ? [] : [{ routineId: routine.id, signature }];
      });
      // Their webhooks go through the server's GitHub login: only the owner
      // removes such a bot.
      if (gitHubOnes.length > 0) asOwner(ctx);
      store.remove(botId);
      await telegram.forgetBot(botId);
      await slack.forgetBot(botId);
      const left: GitHubLeft[] = [];
      for (const { routineId, signature } of gitHubOnes)
        left.push(...(await gitHub.release(routineId, signature)));
      return { ok: true as const, left };
    },
    "bots.v1.setHidden": ({ botId, hidden }, ctx) => {
      store.setHidden(botId, hidden, actorOf(ctx));
      return { ok: true as const };
    },
    "bots.v2.mains": async ({ keys }) => {
      const mains = await mainThreads(keys, "display");
      return Object.fromEntries(
        keys.map((key) => {
          const main = mains.get(key);
          return [key, main?.open ? main.threadId : null];
        }),
      );
    },
    "bots.v1.assign": (input, ctx) =>
      assign(input, store.assignmentOf(input.threadId), actorOf(ctx)),
    "bots.v1.setCompleted": ({ threadId, completed }) => {
      const seen = store.assignmentOf(threadId);
      if (seen === null) throw new BotsError("not_found", agentText.notABot);
      return setCompleted(threadId, completed, () => {
        if (!isDeepStrictEqual(store.assignmentOf(threadId), seen))
          throw new BotsError("conflict", agentText.reassigned);
      });
    },
    "bots.v1.startThread": async ({ botId, request }) => {
      const picked = Object.fromEntries(
        SPAWN_FIELDS.filter((field) => field in request).map((field) => [field, request[field]]),
      );
      // The composer's request is validated by the server's own spawn schema.
      const spawnArgs = picked as unknown as Parameters<typeof bb.sdk.threads.spawn>[0];
      const token = await decide(
        (reads) => mainThread(botId, reads),
        (main) => store.addPendingStart(botId, main === undefined ? [] : [main.threadId]),
      );
      const result = await startWith(token, (startToken) =>
        bb.sdk.threads.spawn({ ...spawnArgs, pluginMetadata: { [START_TOKEN]: startToken } }),
      );
      store.saveDefaults(botId, defaultsFrom(request));
      return result;
    },
    "bots.v1.events": ({ botId, limit }) => {
      store.get(botId);
      return { events: store.events(botId, limit ?? 50) };
    },
    "bots.v2.main": ({ botId }) =>
      decide(
        (reads) => mainThread(botId, reads),
        (main) => ({ threadId: main?.open ? main.threadId : null }),
      ),
    "bots.v2.assign": ({ seen, ...input }, ctx) => assign(input, seen, actorOf(ctx)),
    "bots.v2.setCompleted": ({ botId, thread, completed }) =>
      setCompleted(thread.threadId, completed, (standing) => {
        // A sub-thread without its own place in the bot carries no mark.
        if (store.botOfThread(thread.threadId) !== botId || !isAsSeen(standing, botId, thread))
          throw new BotsError("conflict", agentText.treeChanged);
      }),
    "bots.v2.moveThreads": (input) => moveInTurn(input.botId, () => moveThreads(input)),
    "bots.v2.moveToTop": (input) => moveInTurn(input.botId, () => moveToTop(input)),
    "bots.v2.launch": ({ botId, message }, ctx) => launch(botId, message, actorOf(ctx)),
    "bots.v2.reorderBots": ({ botIds, seen }) => {
      store.reorderBots(botIds, seen);
      return { ok: true as const };
    },
    "bots.v2.createSection": ({ name }) => store.createSection(name),
    "bots.v2.renameSection": ({ sectionId, name }) => {
      store.renameSection(sectionId, name);
      return { ok: true as const };
    },
    "bots.v2.removeSection": ({ sectionId }) => {
      store.removeSection(sectionId);
      return { ok: true as const };
    },
    "bots.v2.arrange": ({ arrangement, seen }) => {
      store.arrange(arrangement, seen);
      return { ok: true as const };
    },
    "bots.v2.routines": async ({ botId }) => {
      const { summary } = await views();
      if (botId !== undefined) {
        const own = routinesOf(store, botId);
        return { routines: own.map(summary), total: own.length };
      }
      const { routines: shown, total } = allRoutines(store, ROUTINES_SHOWN_MAX);
      return { routines: shown.map(summary), total };
    },
    "bots.v2.routine": async ({ routineId }) => {
      const { detail } = await views();
      return detail(ownerRoutines.routineOf(routineId, "owner"));
    },
    "bots.v2.setRoutineEnabled": ({ routineId, enabled }, ctx) => {
      asOwner(ctx);
      if (enabled) ownerRoutines.turnOn(routineId, "owner");
      else ownerRoutines.turnOff(routineId, "owner");
      return { ok: true as const };
    },
    "bots.v2.runRoutine": async ({ routineId }, ctx) => {
      asOwner(ctx);
      const { run } = await ownerRoutines.runNow(routineId, "owner");
      return { threadId: run.threadId };
    },
    "bots.v2.removeRoutine": async ({ routineId }, ctx) => {
      asOwner(ctx);
      const { left } = await ownerRoutines.remove(routineId, "owner");
      return { ok: true as const, left };
    },
    // A GitHub routine's new address goes into GitHub, not on the screen.
    "bots.v2.newRoutineAddress": async ({ routineId }, ctx) => {
      asOwner(ctx);
      if (gitHubSignatureOf(ownerRoutines.eventOf(routineId, "owner")) !== null) {
        let left: GitHubLeft[];
        try {
          ({ left } = await gitHub.connect(routineId, {}));
        } catch (error) {
          throw new BotsError(
            "conflict",
            strings.routines.events.githubRefused(
              error instanceof GitHubRefused
                ? error.reason
                : error instanceof Error
                  ? error.message
                  : String(error),
            ),
          );
        }
        return { address: null, key: null, left };
      }
      const { address, key } = ownerRoutines.newAddress(routineId, undefined, "owner");
      return { address, key, left: [] };
    },
    "bots.v2.setRoutineSenderKey": ({ routineId, key }, ctx) => {
      asOwner(ctx);
      ownerRoutines.senderKey(routineId, key, "owner");
      return { ok: true as const };
    },
  });

  // Reads without tags are refreshed only together with all the others.
  for (const method of RELEASED_READS)
    bb.rpc.experimental_whileWatched(method, async (_read, signal) => {
      releasedWatches += 1;
      bb.rpc.experimental_invalidateAll();
      await untilAborted(signal);
      releasedWatches -= 1;
    });

  const facts = (bots: readonly BotSummary[]) => {
    const counts = store.conversationCounts();
    return bots.map(({ id, name, role, capabilities, hidden }) => ({
      id,
      name,
      role,
      capabilities,
      hidden,
      conversations: counts.get(id) ?? 0,
    }));
  };
  // Bots are managed from outside them: a bot changes only itself.
  const managerOf = async (threadId: string | undefined) => {
    if (threadId === undefined) throw new BotsError("invalid", agentText.terminal.outsideThread);
    if ((await membersAbove(threadId, new Set())).length > 0)
      throw new BotsError("forbidden", agentText.terminal.notFromBot);
    return { kind: "agent", id: threadId } satisfies Actor;
  };
  // Agents pass "-" for standard input out of habit; stored as text it would
  // silently replace what the bot had.
  const textOption = (value: string | undefined): string | undefined => {
    if (value?.trim() === "-") throw new BotsError("invalid", agentText.terminal.loneDash);
    return value;
  };
  const parsed = <Schema extends z.ZodType>(schema: Schema, value: unknown): z.output<Schema> => {
    const result = schema.safeParse(value);
    if (!result.success) throw new BotsError("invalid", z.prettifyError(result.error));
    return result.data;
  };
  const areasOf = (values: readonly string[] | undefined) =>
    values === undefined || values.length === 0
      ? undefined
      : [
          ...new Set(
            values.map((value) => value.trim().toLowerCase()).filter((value) => value !== ""),
          ),
        ];
  const sectionOf = (reference: string) => {
    const sections = store.sections();
    const byId = sections.find((section) => section.id === reference);
    if (byId !== undefined) return byId.id;
    const named = sections.filter(
      (section) => section.name.toLowerCase() === reference.trim().toLowerCase(),
    );
    if (named.length > 1)
      throw new BotsError("invalid", agentText.terminal.sectionNamedTwice(reference));
    if (named.length === 0) throw new BotsError("not_found", agentText.noSuchSection);
    return named[0]!.id;
  };
  const summaryOf = (bot: BotDetail) => ({
    id: bot.id,
    name: bot.name,
    revision: bot.revision,
    sectionId: bot.sectionId,
  });

  const lines = (bots: ReturnType<typeof facts>) =>
    bots.map((bot) =>
      [bot.id, bot.name, bot.role, bot.capabilities.join(","), bot.conversations].join("\t"),
    );

  // From a task the routine tools' own rules apply, cards included; the
  // owner in their own terminal acts as on the Routines page. The task a
  // command names is advisory until 1ma has logins.
  const routineVerb = (
    summary: string,
    tool: (typeof ROUTINE_TOOLS)[number],
    params: Record<string, unknown>,
    owner: (routineId: string) => Promise<string> | string,
  ) =>
    cliCommand({
      summary,
      positionals: [{ name: "routine", description: agentText.terminal.routineId, required: true }],
      async run(input, ctx) {
        const routineId = input.positionals.routine;
        if (ctx.threadId === undefined) return { exitCode: 0, stdout: await owner(routineId) };
        const stdout = await terminalTools.get(tool)!(
          { routine: routineId, ...params },
          {
            threadId: ctx.threadId,
            projectId: ctx.projectId ?? "",
            signal: ctx.signal ?? new AbortController().signal,
          },
        );
        return { exitCode: 0, stdout };
      },
    });
  const routineVerbs = {
    "routine run": routineVerb(agentText.terminal.routineRun, "routine_run_now", {}, async (id) => {
      const { routine, run } = await ownerRoutines.runNow(id, "owner");
      return agentText.routines.started(routine.name, run.threadId);
    }),
    "routine pause": routineVerb(agentText.terminal.routinePause, "routine_pause", {}, (id) => {
      const routine = ownerRoutines.turnOff(id, "owner");
      return agentText.routines.paused(routine.name, routine.id);
    }),
    "routine resume": routineVerb(
      agentText.terminal.routineResume,
      "routine_update",
      { enable: true },
      (id) => {
        const routine = ownerRoutines.turnOn(id, "owner");
        return agentText.routines.turnedOn(
          routine.name,
          routine.id,
          routine.nextRunAt === null ? null : new Date(routine.nextRunAt).toISOString(),
        );
      },
    ),
    "routine delete": routineVerb(
      agentText.terminal.routineDelete,
      "routine_delete",
      {},
      async (id) => {
        const { routine, left } = await ownerRoutines.remove(id, "owner");
        return [agentText.routines.deleted(routine.name, routine.id), ...leftLines(left)].join(
          "\n",
        );
      },
    ),
    "routine events": routineVerb(agentText.terminal.routineEvents, "routine_events", {}, (id) =>
      JSON.stringify(eventsReport(store, ownerRoutines.routineOf(id, "owner"), false, now())),
    ),
  };

  const packageActor = async (threadId?: string): Promise<Actor> => {
    if (threadId === undefined) return { kind: "owner", id: null };
    if (!(await routineHost.mayConfirm(threadId)))
      throw new BotsError("forbidden", packageText.ownerOnly);
    return managerOf(threadId);
  };
  registerTool({
    name: "bot_package",
    description: packageText.tool,
    parameters: packageTool,
    execute: async ({ action, botId, ...input }, ctx) => {
      const actor = await packageActor(ctx.threadId);
      if (action === "export" && botId && !input.package && !input.newChat)
        return JSON.stringify(templates.exportPackage(botId));
      if (action === "import" && botId === undefined)
        return JSON.stringify(templates.install(parsed(importInput, input), actor));
      throw new BotsError("invalid", packageText.invalid);
    },
  });
  const botArgument = { name: "botId", description: packageText.botId, required: true } as const;
  const operatorOnly = (threadId?: string) => {
    if (threadId !== undefined) throw new BotsError("forbidden", packageText.operatorOnly);
  };
  const jsonResult = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value) });
  const packageCommands = {
    "connector prepare": cliCommand({
      summary: outwardAgentText.prepare,
      positionals: [botArgument],
      run(input, ctx) {
        operatorOnly(ctx.threadId);
        store.get(input.positionals.botId);
        return jsonResult(connectorForms.prepare(input.positionals.botId));
      },
    }),
    "connector provision": cliCommand({
      summary: outwardAgentText.provision,
      positionals: [
        botArgument,
        { name: "kind", description: outwardAgentText.kind, required: true },
        { name: "ticket", description: outwardAgentText.ticket, required: true },
      ],
      run(input, ctx) {
        operatorOnly(ctx.threadId);
        const { botId, kind, ticket } = input.positionals;
        store.get(botId);
        telegram.configureConnector(
          botId,
          parsed(connectorKind, kind),
          connectorForms.take(botId, ticket),
        );
        return jsonResult({ ok: true });
      },
    }),
    "package import": cliCommand({
      summary: packageText.import,
      options: {
        input: { type: "string", stdin: true, description: packageText.input, required: true },
      },
      async run(input, ctx) {
        const actor = await packageActor(ctx.threadId);
        let value: unknown;
        try {
          value = JSON.parse(input.options.input);
        } catch {
          throw new BotsError("invalid", packageText.invalid);
        }
        return jsonResult(templates.install(parsed(importInput, value), actor));
      },
    }),
    "package export": cliCommand({
      summary: packageText.export,
      positionals: [botArgument],
      async run(input, ctx) {
        await packageActor(ctx.threadId);
        return jsonResult(templates.exportPackage(input.positionals.botId));
      },
    }),
    "telegram prepare": cliCommand({
      summary: packageText.prepare,
      positionals: [botArgument],
      run(input, ctx) {
        operatorOnly(ctx.threadId);
        return jsonResult(prepareTelegram(input.positionals.botId));
      },
    }),
    "telegram provision": cliCommand({
      summary: packageText.provision,
      positionals: [
        botArgument,
        { name: "ticket", description: packageText.ticket, required: true },
      ],
      async run(input, ctx) {
        operatorOnly(ctx.threadId);
        return jsonResult(
          await provisionTelegram(input.positionals.botId, input.positionals.ticket),
        );
      },
    }),
    "telegram code": cliCommand({
      summary: packageText.code,
      positionals: [botArgument],
      run(input, ctx) {
        operatorOnly(ctx.threadId);
        return jsonResult({ pairCode: telegram.enrollmentCode(input.positionals.botId) });
      },
    }),
  };

  bb.cli.register(
    defineCli({
      name: "bot",
      summary: agentText.terminal.summary,
      description: agentText.terminal.description,
      commands: {
        list: cliCommand({
          summary: "List all bots",
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          run(input) {
            const bots = facts(store.list());
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(bots) : lines(bots).join("\n"),
            };
          },
        }),
        find: cliCommand({
          summary: `Find bots by name, role or work area; at most ${CLI_ROWS_MAX}`,
          positionals: [
            {
              name: "text",
              description: "Text in the name, role or work areas; any when left out",
            },
          ],
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          run(input) {
            const found = matching(store.list(), input.positionals.text ?? "");
            const bots = facts(found.slice(0, CLI_ROWS_MAX));
            if (input.options.json)
              return { exitCode: 0, stdout: JSON.stringify({ bots, total: found.length }) };
            return {
              exitCode: 0,
              stdout: [
                ...lines(bots),
                ...(found.length > bots.length
                  ? [strings.moreInList(found.length - bots.length)]
                  : []),
              ].join("\n"),
            };
          },
        }),
        whoami: cliCommand({
          summary: agentText.terminal.whoami,
          run(_input, ctx) {
            if (ctx.threadId === undefined)
              throw new BotsError("invalid", agentText.terminal.noThread);
            return { exitCode: 0, stdout: instructionsOf(store.get(requireBot(ctx.threadId))) };
          },
        }),
        routines: cliCommand({
          summary: agentText.terminal.routines(CLI_ROWS_MAX),
          positionals: [{ name: "bot", description: agentText.terminal.routinesOf }],
          options: { json: { type: "boolean", description: "Emit machine-readable JSON" } },
          async run(input, ctx) {
            const reference = input.positionals.bot;
            // A chat's task sees here what its tools show it.
            const self = ctx.threadId === undefined ? null : store.botOfThread(ctx.threadId);
            const seen = self === null ? null : await chats.visible(ctx.threadId!, self);
            const listed = (own: Routine[]) => ({ routines: own, total: own.length });
            const found =
              self !== null && seen !== null
                ? listed(routinesOf(store, self).filter(({ id }) => seen.has(id)))
                : reference === undefined
                  ? allRoutines(store, CLI_ROWS_MAX)
                  : listed(routinesOf(store, resolveBot(store, reference)));
            const { summary } = await views();
            const shown = found.routines.map(summary);
            if (input.options.json)
              return {
                exitCode: 0,
                stdout: JSON.stringify({ routines: shown, total: found.total }),
              };
            const names = new Map(store.list().map((bot) => [bot.id, bot.name]));
            return {
              exitCode: 0,
              stdout: [
                ...shown.map((routine) =>
                  [
                    routine.id,
                    routine.name,
                    names.get(routine.botId) ?? routine.botId,
                    routine.now ??
                      (routine.proposed
                        ? "proposed"
                        : !routine.enabled
                          ? "off"
                          : routine.pausedReason === null
                            ? "on"
                            : agentText.terminal.paused[routine.pausedReason]),
                    routine.schedule,
                    routine.nextRunAt === null ? "" : new Date(routine.nextRunAt).toISOString(),
                  ].join("\t"),
                ),
                ...(found.total > shown.length
                  ? [agentText.terminal.moreRoutines(found.total - shown.length)]
                  : []),
              ].join("\n"),
            };
          },
        }),
        ...routineVerbs,
        ...packageCommands,
        call: cliCommand({
          summary: agentText.terminal.call,
          positionals: [
            {
              name: "tool",
              description: agentText.terminal.tool([...TOOLS, ...ROUTINE_TOOLS]),
              required: true,
            },
          ],
          options: {
            input: {
              type: "string",
              placeholder: "json",
              stdin: true,
              description: agentText.terminal.input,
            },
          },
          async run(input, ctx) {
            if (ctx.threadId === undefined)
              throw new BotsError("invalid", agentText.terminal.noThread);
            const tool = terminalTools.get(input.positionals.tool);
            if (tool === undefined)
              throw new BotsError("not_found", agentText.terminal.noTool(input.positionals.tool));
            const text = input.options.input?.trim() || "{}";
            let params: unknown;
            try {
              params = JSON.parse(text);
            } catch {
              throw new BotsError("invalid", agentText.terminal.notJson);
            }
            const stdout = await tool(params, {
              threadId: ctx.threadId,
              projectId: ctx.projectId ?? "",
              signal: ctx.signal ?? new AbortController().signal,
            });
            return { exitCode: 0, stdout };
          },
        }),
        create: cliCommand({
          summary: agentText.terminal.create,
          positionals: [{ name: "name", description: agentText.terminal.name, required: true }],
          options: {
            role: { type: "string", placeholder: "text", description: agentText.terminal.role },
            areas: {
              type: "string",
              placeholder: "list",
              repeatable: true,
              split: ",",
              description: agentText.terminal.areas,
            },
            goal: { type: "string", placeholder: "text", description: agentText.terminal.goal },
            instructions: {
              type: "string",
              placeholder: "text",
              stdin: true,
              description: agentText.terminal.instructions,
            },
            section: {
              type: "string",
              placeholder: "name",
              description: agentText.terminal.section,
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const actor = await managerOf(ctx.threadId);
            const fields = parsed(createBotInput, {
              name: input.positionals.name,
              role: input.options.role,
              capabilities: areasOf(input.options.areas),
              goal: textOption(input.options.goal),
              instructions: textOption(input.options.instructions),
            });
            const sectionId =
              input.options.section === undefined ? undefined : sectionOf(input.options.section);
            const bot = store.transaction(() => {
              const created = create(fields, actor);
              return sectionId === undefined
                ? created
                : store.update({
                    botId: created.id,
                    expectedRevision: created.revision,
                    sectionId,
                  });
            });
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(summaryOf(bot)) : bot.id,
            };
          },
        }),
        update: cliCommand({
          summary: agentText.terminal.update,
          positionals: [{ name: "bot", description: agentText.terminal.bot, required: true }],
          options: {
            name: { type: "string", placeholder: "text", description: agentText.terminal.name },
            role: { type: "string", placeholder: "text", description: agentText.terminal.role },
            areas: {
              type: "string",
              placeholder: "list",
              repeatable: true,
              split: ",",
              description: agentText.terminal.areas,
            },
            goal: { type: "string", placeholder: "text", description: agentText.terminal.goal },
            instructions: {
              type: "string",
              placeholder: "text",
              stdin: true,
              description: agentText.terminal.instructions,
            },
            section: {
              type: "string",
              placeholder: "name",
              description: agentText.terminal.section,
            },
            "no-section": { type: "boolean", description: agentText.terminal.noSection },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const actor = await managerOf(ctx.threadId);
            const { section, "no-section": noSection } = input.options;
            if (section !== undefined && noSection)
              throw new BotsError("invalid", agentText.terminal.sectionAndNoSection);
            // A file that could not be read arrives as empty text.
            if (input.options.instructions?.trim() === "")
              throw new BotsError("invalid", agentText.terminal.emptyInstructions);
            const botId = resolveBot(store, input.positionals.bot);
            const changes = {
              name: input.options.name,
              role: input.options.role,
              capabilities: areasOf(input.options.areas),
              goal: textOption(input.options.goal),
              instructions: textOption(input.options.instructions),
              sectionId: noSection ? null : section === undefined ? undefined : sectionOf(section),
            };
            if (Object.values(changes).every((value) => value === undefined))
              throw new BotsError("invalid", agentText.terminal.nothingToChange);
            const bot = update(
              parsed(updateBotInput, {
                botId,
                expectedRevision: store.get(botId).revision,
                ...changes,
              }),
              actor,
            );
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(summaryOf(bot)) : bot.id,
            };
          },
        }),
        assign: cliCommand({
          summary: agentText.terminal.assign,
          positionals: [{ name: "bot", description: agentText.terminal.assignee, required: true }],
          options: {
            thread: { type: "string", placeholder: "id", description: agentText.terminal.thread },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            const actor = await managerOf(ctx.threadId);
            const threadId = input.options.thread ?? actor.id;
            const reference = input.positionals.bot;
            const botId = reference === "none" ? null : resolveBot(store, reference);
            const assigned = await assign({ threadId, botId }, store.assignmentOf(threadId), actor);
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify({ threadId, ...assigned })
                : `${threadId}\t${assigned.botId ?? "none"}`,
            };
          },
        }),
        sections: cliCommand({
          summary: agentText.terminal.sections,
          options: {
            add: { type: "string", placeholder: "name", description: agentText.terminal.add },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            if (input.options.add !== undefined) {
              await managerOf(ctx.threadId);
              const section = store.createSection(parsed(sectionNameSchema, input.options.add));
              return {
                exitCode: 0,
                stdout: input.options.json ? JSON.stringify(section) : section.id,
              };
            }
            const sections = store.sections();
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(sections)
                : sections.map((section) => `${section.id}\t${section.name}`).join("\n"),
            };
          },
        }),
        start: cliCommand({
          summary: agentText.terminal.start,
          description: agentText.launch.help,
          positionals: [
            {
              name: "bot",
              description: "Bot id, or its name when only one has it",
              required: true,
            },
          ],
          options: {
            message: {
              type: "string",
              placeholder: "text",
              stdin: true,
              description: "First message; without it, the one in the bot's settings",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            if (
              ctx.threadId !== undefined &&
              (await membersAbove(ctx.threadId, new Set())).length > 0
            ) {
              throw new BotsError("forbidden", agentText.launch.notFromBot);
            }
            const started = await launch(
              resolveBot(store, input.positionals.bot),
              textOption(input.options.message)?.trim() || undefined,
              ctx.threadId === undefined
                ? { kind: "system", id: "bb 1ma-bots start" }
                : { kind: "agent", id: ctx.threadId },
            );
            return {
              exitCode: 0,
              stdout: input.options.json ? JSON.stringify(started) : started.threadId,
            };
          },
        }),
      },
    }),
  );
}
