import { isDeepStrictEqual } from "node:util";
import type {
  PluginAgentToolContext,
  PluginAgentToolResult,
  PluginInteractionRequest,
  PluginInteractionResult,
} from "@get-bb/plugin-sdk";
import { Webhook } from "standardwebhooks";
import { z } from "zod";
import { agentText, routineCard, strings } from "../../strings.js";
import { botNameSchema } from "../contract.js";
import { BotsError } from "../errors.js";
import { resolveBot } from "../letters.js";
import { DAY_MS, HOUR_MS, LETTER_MAX } from "../limits.js";
import type { BotStore } from "../store.js";
import { CARD_NO, CARD_YES, isConfirmed, ROUTINE_CARD, type RoutineCard } from "./card.js";
import { scheduleFormatter, scheduleInWords, type Language } from "./describe.js";
import {
  countsOn,
  issueAddress,
  recentEvents,
  SAMPLES_KEPT,
  samplesOf,
  SETUP_MS,
  type Sample,
} from "./events.js";
import {
  gitHubSignatureOf,
  isConnected,
  validEvents,
  validRepo,
  type GitHubHooks,
  type GitHubSignature,
} from "./github.js";
import { addressOf } from "./hooks.js";
import type { RoutineKeys } from "./keys.js";
import {
  matchesWebhookCall,
  WEBHOOK_WHERE_OPS,
  webhookBodyFits,
  webhookFiltersProblem,
} from "./orca/webhook-matcher.js";
import { fencedLines, fieldsOf, pickedData, shownValues, viewOf } from "./payload.js";
import {
  EVENTS_PER_HOUR_DEFAULT,
  validateTrigger,
  type EventFilter,
  type EventSignature,
  type EventTrigger,
  type GitHubLeft,
  type RoutineTrigger,
} from "./schedule.js";
import { languageOf, type RoutineScheduler } from "./scheduler.js";
import * as data from "./store.js";
import type { ChatSchedules } from "../chat/schedules.js";
import type { Routine, StartSettings } from "./store.js";

export const PROPOSALS_PER_BOT_MAX = data.PROPOSALS_PER_BOT_MAX;
export const CARD_TIMEOUT_MS = DAY_MS;
const LISTED_MAX = 200;
const LAST_RUNS = 5;
const MESSAGE_LISTED_MAX = 300;
const RECENT_EVENTS = 20;

export const ROUTINE_TOOLS = [
  "routine_list",
  "routine_create",
  "routine_update",
  "routine_pause",
  "routine_delete",
  "routine_run_now",
  "routine_event_address",
  "routine_events",
  "routine_test_filter",
  "routine_github_connect",
  "routine_github_redeliver",
] as const;

export type Via = "tool" | "terminal";

export interface RoutineToolHost {
  store: BotStore;
  now(): number;
  scheduler: RoutineScheduler;
  // A turn the owner opened by writing in a task no routine started.
  mayConfirm(threadId: string): Promise<boolean>;
  // The New tasks settings a routine of this bot starts with; refuses
  // when one is missing.
  startSettings(botId: string): StartSettings;
  projectName(projectId: string): Promise<string>;
  pausedAll(): Promise<boolean>;
  ask(request: PluginInteractionRequest, signal?: AbortSignal): Promise<PluginInteractionResult>;
  botOfThread(threadId: string): string;
  keys: RoutineKeys;
  github: GitHubHooks;
  // Routines asked for in Telegram and Slack.
  chats: ChatSchedules;
  warn(message: string): void;
}

export interface RoutineTool<Schema extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  parameters: Schema;
  execute(
    params: z.output<Schema>,
    ctx: PluginAgentToolContext,
    via: Via,
  ): PluginAgentToolResult | Promise<PluginAgentToolResult>;
}

const tool = <Schema extends z.ZodType>(definition: RoutineTool<Schema>) =>
  definition as unknown as RoutineTool;

// In a turn from a chat: the bot and its routines that chat may see, so one
// person's requests stay out of another's conversation. Null elsewhere.
const inChat = async ({ store, chats }: RoutineToolHost, threadId: string) => {
  const botId = store.botOfThread(threadId);
  const routines = botId === null ? null : await chats.visible(threadId, botId);
  return botId === null || routines === null ? null : { botId, routines };
};

const OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/iu;

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

const routineId = z.string().trim().min(1).describe("The routine's id, from routine_list.");
const triggerFields = {
  cron: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      "5-field cron: minute hour day-of-month month day-of-week, in timezone; day-of-week takes plain days only, no L or #.",
    ),
  runAt: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe("One run instead of a schedule: ISO 8601 date and time with its offset."),
};
const timezone = z
  .string()
  .trim()
  .min(1)
  .describe("The owner's IANA time zone, for example Europe/Warsaw.");
const message = z.string().trim().min(1).max(LETTER_MAX);
const maxPerHour = z
  .number()
  .int()
  .optional()
  .describe(`At most this many tasks an hour, 1 to 60; ${EVENTS_PER_HOUR_DEFAULT} when left out.`);
const SIGNATURES = ["none", "standard-webhooks"] as const;
const signature = z
  .enum(SIGNATURES)
  .optional()
  .describe(
    "none: the address alone is the key (forms, CRMs, ERPs). standard-webhooks: 1ma makes a signing key for senders that sign the Standard Webhooks or Svix way.",
  );
const githubFields = z
  .strictObject({
    repo: z.string().trim().describe("The repository, owner/name."),
    events: z
      .array(z.string().trim())
      .describe('GitHub event names (issues, pull_request, push…) or ["*"].'),
  })
  .describe("For GitHub: the repository and events; then call routine_github_connect.");
const filterFields = {
  where: z
    .array(
      z.strictObject({
        path: z.string().describe("body.x.y or headers.name; array items as [0]."),
        op: z.enum(WEBHOOK_WHERE_OPS),
        values: z.array(z.string()).optional(),
      }),
    )
    .optional()
    .describe("Conditions an event must meet, all of them."),
  textContains: z
    .string()
    .optional()
    .describe("Text the event must contain anywhere, in any case."),
  pick: z
    .array(z.string())
    .optional()
    .describe("The fields the bot sees of each event, in this order; nothing else of it."),
};

export type EventRoutine = Routine & { trigger: EventTrigger };
type Signature = (typeof SIGNATURES)[number];
// A Standard Webhooks key as senders show it: whsec_ and 24 to 64 bytes in base64.
const SENDER_KEY = /^(?:whsec_)?([A-Za-z0-9+/]{32,88}={0,2})$/u;
export const isEvent = (routine: Routine): routine is EventRoutine =>
  routine.trigger.type === "event";

const opens = (key: string) => {
  try {
    new Webhook(key);
    return true;
  } catch {
    return false;
  }
};

const signatureOf = (scheme: Signature): Exclude<EventSignature, { scheme: "github" }> =>
  scheme === "none" ? { scheme } : { scheme, keyOrigin: "made" };

function eventTriggerOf(input: {
  signature?: (typeof SIGNATURES)[number];
  github?: { repo: string; events: string[] };
  maxPerHour?: number;
}): EventTrigger {
  if (input.github !== undefined && input.signature !== undefined)
    throw new BotsError("invalid", agentText.routines.noGithubWithSignature);
  return {
    type: "event",
    tokenHash: null,
    issuedAt: null,
    signature:
      input.github === undefined
        ? signatureOf(input.signature ?? "none")
        : {
            scheme: "github",
            repo: validRepo(input.github.repo),
            events: validEvents(input.github.events),
            hook: null,
          },
    filter: null,
    maxPerHour: input.maxPerHour ?? EVENTS_PER_HOUR_DEFAULT,
    setupUntil: null,
    fullAccessConfirmed: false,
  };
}

// The conditions and fields given in a call, over the routine's own.
function filterOf(
  input: { where?: EventFilter["where"]; textContains?: string; pick?: string[] },
  own: EventFilter | null,
): EventFilter {
  const where = input.where ?? own?.where;
  const textContains = input.textContains ?? own?.textContains;
  const filter: EventFilter = {
    ...(where !== undefined && where.length > 0 && { where }),
    ...(textContains !== undefined && textContains !== "" && { textContains }),
    pick: input.pick ?? own?.pick ?? [],
  };
  const problem = webhookFiltersProblem(filter);
  if (problem !== null) throw new BotsError("invalid", problem);
  return filter;
}

export const leftLines = (left: readonly GitHubLeft[]) =>
  left.map(({ repo, reason }) => agentText.github.left(repo, reason));

// A trigger as tools show it: never the address's hash.
function publicTrigger(trigger: RoutineTrigger) {
  if (trigger.type !== "event") return trigger;
  const { signature } = trigger;
  return {
    type: trigger.type,
    signature: signature.scheme,
    ...(signature.scheme === "github" && {
      github: {
        repo: signature.repo,
        events: signature.events,
        connected: isConnected(signature),
      },
    }),
    addressIssuedAt: iso(trigger.issuedAt),
    inSetup: trigger.filter === null,
    setupUntil: iso(trigger.setupUntil),
    filter: trigger.filter,
    maxPerHour: trigger.maxPerHour,
  };
}

function triggerOf(input: { cron?: string; runAt?: string; timezone?: string }): RoutineTrigger {
  if ((input.cron === undefined) === (input.runAt === undefined) || input.timezone === undefined)
    throw new BotsError("invalid", agentText.routines.oneTrigger);
  if (input.cron !== undefined)
    return { type: "schedule", cron: input.cron, timezone: input.timezone };
  const runAt = OFFSET.test(input.runAt!) ? Date.parse(input.runAt!) : Number.NaN;
  if (!Number.isFinite(runAt)) throw new BotsError("invalid", agentText.routines.badRunAt);
  return { type: "once", runAt, timezone: input.timezone };
}

const textResult = (text: string, isError = false): PluginAgentToolResult =>
  isError ? { content: [{ type: "text", text }], isError } : text;

const shape = (routine: Routine) => ({
  botId: routine.botId,
  name: routine.name,
  trigger: routine.trigger,
  message: routine.message,
  enabled: routine.enabled,
});

type CardKind = "create" | "change" | "delete";

// Who a refusal speaks to: the owner acting themselves, or an agent.
export type Asker = "owner" | "agent";

// Data from outside reaches a task that may do anything only with the
// owner's Yes on a card that said so.
export const unconfirmedFullAccess = (routine: Routine, settings: StartSettings) =>
  isEvent(routine) && settings.permissionMode === "full" && !routine.trigger.fullAccessConfirmed;

export function conditionsInWords(filter: EventFilter, language: Language): string {
  const ops = routineCard[language].event.ops;
  const named = (path: string) => (path.startsWith("body.") ? path.slice(5) : path);
  const parts = (filter.where ?? []).map(({ path, op, values = [] }) =>
    op === "exists" || op === "!exists"
      ? ops[op](named(path))
      : ops[op](named(path), values.join(", ")),
  );
  if (filter.textContains !== undefined) parts.push(ops.text(filter.textContains));
  return parts.length === 0
    ? routineCard[language].event.anyEvent
    : parts.join(language === "ru" ? " и " : " and ");
}

// The card's lines about an event routine: what it waits for, what the
// bot sees of it, how often, and full access when its tasks have it.
function eventLines(
  trigger: EventTrigger,
  coworker: string,
  settings: StartSettings,
  language: Language,
): string[] {
  const texts = routineCard[language].event;
  const pick = trigger.filter?.pick ?? [];
  return [
    texts.conditions(
      trigger.filter === null ? texts.anyEvent : conditionsInWords(trigger.filter, language),
    ),
    pick.length === 0
      ? texts.seesNothing(coworker)
      : texts.sees(
          coworker,
          pick.map((path) => (path.startsWith("body.") ? path.slice(5) : path)).join(", "),
        ),
    texts.perHour(trigger.maxPerHour),
    ...(settings.permissionMode === "full" ? [texts.fullAccess] : []),
  ];
}

// What the owner does to a routine without a card, and what an agent's tool
// does once the owner confirmed it. Each reads the routine again as it acts.
export function routineActions(host: RoutineToolHost) {
  const { store } = host;

  const routineOf = (id: string, asker: Asker = "agent") => {
    const routine = data.getRoutine(store, id);
    if (routine === null)
      throw new BotsError(
        "not_found",
        asker === "owner" ? strings.routines.unavailable : agentText.routines.noRoutine(id),
      );
    return routine;
  };

  const settingsOf = (botId: string, asker: Asker = "agent") => {
    try {
      return host.startSettings(botId);
    } catch (error) {
      throw new BotsError(
        "invalid",
        `${error instanceof Error ? error.message : String(error)} ${
          asker === "owner" ? strings.routines.chooseSettings : agentText.routines.setUpFirst
        }`,
      );
    }
  };

  const eventOf = (id: string, asker: Asker): EventRoutine => {
    const routine = routineOf(id, asker);
    if (!isEvent(routine))
      throw new BotsError("invalid", agentText.routines.eventOnly(routine.name, routine.id));
    return routine;
  };

  // Commits a routine change that may switch its key: a new key is written
  // under its own id first and the old file goes only after the commit, so a
  // refused change leaves the old key on and the new one unused.
  const rekeyed = <T>(
    routine: EventRoutine,
    key: string | null,
    commit: (keyId: string | undefined) => T,
  ): T => {
    const before = routine.trigger.signature;
    const keyId = key === null ? undefined : host.keys.write(routine.id, key);
    let result: T;
    try {
      result = commit(keyId);
    } catch (error) {
      if (keyId !== undefined) host.keys.remove(routine.id, keyId);
      throw error;
    }
    if (before.scheme !== "none") {
      const now = data.getRoutine(store, routine.id)?.trigger;
      const kept =
        now?.type === "event" &&
        now.signature.scheme === before.scheme &&
        now.signature.keyId === before.keyId;
      if (!kept) host.keys.remove(routine.id, before.keyId);
    }
    return result;
  };
  return {
    routineOf,
    settingsOf,
    eventOf,
    // A new address, and a new 1ma-made key with it; the sender's own key stays.
    newAddress(id: string, scheme: Signature | undefined, asker: Asker) {
      const routine = eventOf(id, asker);
      const own = routine.trigger.signature;
      if (own.scheme === "github" && scheme === undefined)
        throw new BotsError("invalid", agentText.routines.githubAddress);
      const signature =
        own.scheme !== "github" &&
        (scheme === undefined ||
          (scheme === own.scheme &&
            own.scheme === "standard-webhooks" &&
            own.keyOrigin === "imported"))
          ? own
          : signatureOf(scheme ?? "none");
      const key =
        signature.scheme !== "none" && signature.keyOrigin === "made" ? host.keys.make() : null;
      const token = rekeyed(routine, key, (keyId) =>
        issueAddress(
          store,
          routine,
          keyId === undefined || signature.scheme === "none" ? signature : { ...signature, keyId },
          host.now(),
        ),
      );
      return { routine, address: addressOf(routine.id, token), key };
    },
    // The sender's own key: from now on only events it signed are taken.
    senderKey(id: string, given: string, asker: Asker) {
      const key = given.trim();
      const bytes = SENDER_KEY.exec(key)?.[1];
      const size = bytes === undefined ? 0 : Buffer.from(bytes, "base64").length;
      if (size < 24 || size > 64 || !opens(key))
        throw new BotsError("invalid", strings.routines.badKey);
      const routine = eventOf(id, asker);
      if (routine.trigger.signature.scheme === "github")
        throw new BotsError("invalid", strings.routines.githubKey);
      rekeyed(routine, key, (keyId) =>
        data.updateRoutine(
          store,
          routine.id,
          {
            trigger: {
              ...routine.trigger,
              signature: {
                scheme: "standard-webhooks",
                keyOrigin: "imported",
                keyId,
              },
            },
          },
          host.now(),
        ),
      );
    },
    turnOn: (id: string, asker: Asker) =>
      store.transaction(() => {
        const routine = routineOf(id, asker);
        const settings = settingsOf(routine.botId, asker);
        if (unconfirmedFullAccess(routine, settings))
          throw new BotsError(
            "forbidden",
            asker === "owner"
              ? strings.routines.fullAccessFromChat
              : agentText.routines.fullAccessFromChat,
          );
        return data.setRoutineEnabled(store, id, true, host.now());
      }),
    turnOff: (id: string, asker: Asker) =>
      store.transaction(() => {
        routineOf(id, asker);
        return data.setRoutineEnabled(store, id, false, host.now());
      }),
    // Deletes the routine, then its GitHub webhook; says why one is left.
    async remove(id: string, asker: Asker) {
      const routine = store.transaction(() => {
        const found = routineOf(id, asker);
        data.deleteRoutine(store, id);
        return found;
      });
      const left = await host.github.release(routine.id, gitHubSignatureOf(routine));
      return { routine, left };
    },
    async runNow(id: string, asker: Asker) {
      const routine = routineOf(id, asker);
      settingsOf(routine.botId, asker);
      if (isEvent(routine)) throw new BotsError("conflict", agentText.routines.notForEvents);
      if (await host.pausedAll()) throw new BotsError("conflict", agentText.routines.pausedAll);
      if (!routine.enabled || routine.pausedReason !== null)
        throw new BotsError("conflict", agentText.routines.pausedNotRun(routine.name));
      if (data.openRunOf(store, routine.id) !== null)
        throw new BotsError("conflict", agentText.routines.alreadyOpen);
      const refusal = data.admission(store, routine, host.now());
      if (refusal === "busy")
        throw new BotsError("conflict", agentText.routines.busy(data.RUNNING_MAX));
      if (refusal === "daily-cap")
        throw new BotsError("conflict", agentText.routines.dailyCap(data.DAILY_RUNS_MAX));
      if (refusal !== null) throw new BotsError("conflict", agentText.routines.alreadyOpen);
      const run = await host.scheduler.runNow(routineOf(id, asker));
      if (run === null) throw new BotsError("conflict", agentText.routines.alreadyOpen);
      if (run.status === "skipped")
        throw new BotsError("conflict", agentText.routines.pausedNotRun(routine.name));
      if (run.status === "failed" || run.status === "timed_out")
        throw new BotsError("conflict", run.error ?? agentText.routines.alreadyOpen);
      return { routine, run };
    },
  };
}

const sampleShown = (sample: Sample, values: boolean) => {
  const call = viewOf(sample.headers, sample.body, sample.contentType);
  return {
    receivedAt: iso(sample.receivedAt),
    contentType: sample.contentType,
    size: sample.body.length,
    fields: fieldsOf(call),
    ...(values && { values: shownValues(call) }),
  };
};

// What reached an event routine: samples, recent events and today's counts;
// values only when the owner asked in their own turn.
export function eventsReport(store: BotStore, routine: Routine, values: boolean, now: number) {
  if (!isEvent(routine))
    throw new BotsError("invalid", agentText.routines.eventOnly(routine.name, routine.id));
  const samples = samplesOf(store, routine.id, now);
  return {
    routine: {
      id: routine.id,
      name: routine.name,
      enabled: routine.enabled,
      pausedReason: routine.pausedReason,
      trigger: publicTrigger(routine.trigger),
    },
    samples: samples.map((sample) => sampleShown(sample, values)),
    ...(samples.length === 0 && { note: agentText.routines.goneSample }),
    recentEvents: recentEvents(store, routine.id, RECENT_EVENTS).map((event) => ({
      receivedAt: iso(event.receivedAt),
      status: event.status,
      run: event.runId,
      fields: event.data.map(([path]) => path),
      ...(values && { values: fencedLines(event.data) }),
    })),
    today: countsOn(store, routine.id, now),
  };
}

export function routineTools(host: RoutineToolHost): RoutineTool[] {
  const { store } = host;
  const actions = routineActions(host);
  const { routineOf, settingsOf } = actions;

  const ownerOnly = (action: keyof typeof agentText.routines.actions) =>
    new BotsError("forbidden", agentText.routines.ownerOnly(agentText.routines.actions[action]));

  const listed = (routines: Routine[], full: boolean) => {
    const describe = scheduleFormatter("en");
    const names = store.namesOf(routines.map((routine) => routine.botId));
    return routines.map((routine) => ({
      id: routine.id,
      bot: { id: routine.botId, name: names.get(routine.botId) ?? null },
      name: routine.name,
      enabled: routine.enabled,
      pausedReason: routine.pausedReason,
      proposedByTask: routine.proposedByThreadId,
      schedule: describe(routine.trigger),
      trigger: publicTrigger(routine.trigger),
      message:
        full || routine.message.length <= MESSAGE_LISTED_MAX
          ? routine.message
          : `${routine.message.slice(0, MESSAGE_LISTED_MAX)}…`,
      nextRunAt: iso(routine.nextRunAt),
      lastRunAt: iso(routine.lastRunAt),
    }));
  };

  // The owner answers on a card in the calling task; the routine `shown` is
  // what runs once they agree, and `act` applies it to the routine as it was
  // when the card opened.
  const confirm = async (
    kind: CardKind,
    shown: Routine,
    before: Routine,
    act: (settings: StartSettings) => string,
    ctx: PluginAgentToolContext,
    signal: AbortSignal | undefined,
  ): Promise<PluginAgentToolResult> => {
    const language = languageOf(`${shown.name}\n${shown.message}`);
    const texts = routineCard[language];
    const settings = settingsOf(shown.botId);
    const coworker = store.get(shown.botId).name;
    const details = [
      coworker,
      scheduleInWords(shown.trigger, language),
      await host.projectName(settings.projectId),
      settings.model,
      settings.permissionMode,
    ].join(" · ");
    const lines =
      shown.trigger.type === "event" && kind !== "delete"
        ? eventLines(shown.trigger, coworker, settings, language)
        : [];
    const card: RoutineCard = {
      prompt:
        shown.trigger.type === "event"
          ? texts.event[kind](shown.name)
          : texts[kind].title(shown.name),
      shortLabel: shown.trigger.type === "event" ? texts.event.shortLabel : texts.shortLabel,
      options: [
        {
          value: CARD_YES,
          label: texts[kind].yes,
          description: [`${details}.`, ...lines, `${texts.task}: ${shown.message}`].join(
            lines.length === 0 ? " " : "\n",
          ),
        },
        { value: CARD_NO, label: texts[kind].no, description: texts[kind].kept },
      ],
    };
    let result: PluginInteractionResult;
    try {
      result = await host.ask(
        {
          threadId: ctx.threadId,
          rendererId: ROUTINE_CARD,
          title: card.prompt,
          payload: card,
          timeoutMs: CARD_TIMEOUT_MS,
          describeSubmission: (value) => ({
            title: `${isConfirmed(value) ? texts[kind].yes : texts[kind].no}: ${shown.name}`,
          }),
        },
        signal,
      );
    } catch (error) {
      return textResult(
        agentText.routines.notAnswered(
          shown.name,
          shown.id,
          error instanceof Error ? error.message : String(error),
        ),
        true,
      );
    }
    if (result.outcome === "cancelled")
      return textResult(agentText.routines.notAnswered(shown.name, shown.id, result.reason), true);
    if (!isConfirmed(result.value)) return agentText.routines.declined(shown.name, shown.id);
    return store.transaction(() => {
      const now = data.getRoutine(store, before.id);
      if (now === null || !isDeepStrictEqual(shape(now), shape(before)))
        return agentText.routines.changedMeanwhile(shown.name, shown.id);
      let current: StartSettings | null;
      try {
        current = settingsOf(shown.botId);
      } catch {
        current = null;
      }
      if (!isDeepStrictEqual(current, settings))
        return agentText.routines.settingsChanged(shown.name, shown.id);
      try {
        return act(settings);
      } catch (error) {
        if (error instanceof BotsError) return error.message;
        throw error;
      }
    });
  };

  // From the terminal the command returns while the card waits; its answer
  // still applies.
  const confirmed = (
    via: Via,
    ctx: PluginAgentToolContext,
    open: (signal: AbortSignal | undefined) => Promise<PluginAgentToolResult>,
    shown: { name: string; id: string },
  ): PluginAgentToolResult | Promise<PluginAgentToolResult> => {
    if (via === "tool") return open(ctx.signal);
    void open(undefined).catch((error: unknown) => {
      host.warn(
        `routine card for ${shown.id}: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
    return agentText.routines.cardShown(shown.name, shown.id);
  };

  const turnedOn = (id: string) => {
    const routine = data.setRoutineEnabled(store, id, true, host.now());
    return agentText.routines.turnedOn(routine.name, routine.id, iso(routine.nextRunAt));
  };

  // What the owner's Yes confirms of an event routine: whether its tasks may
  // have full access, as the card said.
  const stamped = (
    changes: { name?: string; message?: string; trigger?: RoutineTrigger },
    shown: Routine,
    settings: StartSettings,
  ) =>
    shown.trigger.type === "event"
      ? {
          ...changes,
          trigger: { ...shown.trigger, fullAccessConfirmed: settings.permissionMode === "full" },
        }
      : changes;

  const eventRoutineOf = (id: string): EventRoutine => {
    const routine = routineOf(id);
    if (!isEvent(routine))
      throw new BotsError("invalid", agentText.routines.eventOnly(routine.name, routine.id));
    return routine;
  };

  const issue = (routine: EventRoutine, scheme: Signature | undefined) => {
    const { address, key } = actions.newAddress(routine.id, scheme, "agent");
    const lines = [agentText.routines.address(address, key)];
    if (routine.trigger.filter === null)
      lines.push(agentText.routines.setupNext(SETUP_MS / HOUR_MS, SAMPLES_KEPT));
    return lines.join("\n");
  };

  return [
    tool({
      name: "routine_list",
      description: agentText.tools.routineList,
      parameters: z.object({
        bot: z.string().trim().min(1).optional().describe("A bot's id or name."),
      }),
      execute: async ({ bot }, ctx) => {
        const seen = await inChat(host, ctx.threadId);
        if (seen !== null)
          return JSON.stringify({
            routines: listed(
              data.routinesOf(store, seen.botId).filter(({ id }) => seen.routines.has(id)),
              true,
            ),
          });
        if (bot !== undefined) {
          const botId = resolveBot(store, bot);
          return JSON.stringify({
            routines: listed(data.routinesOf(store, botId), true),
          });
        }
        const { routines, total } = data.allRoutines(store, LISTED_MAX);
        const note = agentText.routines.listed(routines.length, total);
        return JSON.stringify({
          routines: listed(routines, false),
          ...(note !== "" && { note }),
        });
      },
    }),
    tool({
      name: "routine_create",
      description: `${agentText.tools.routineCreate} ${agentText.tools.routineCreateInChat(host.chats.timezone)}`,
      parameters: z.object({
        bot: z.string().trim().min(1).describe("The bot's id or name."),
        name: botNameSchema.describe("A short name the owner recognises."),
        message: message.describe("Everything the routine's task is told."),
        ...triggerFields,
        timezone: timezone
          .optional()
          .describe(timezone.description + " Needed with cron or runAt."),
        onEvent: z
          .literal(true)
          .optional()
          .describe("Runs when another system sends an event, instead of a schedule."),
        signature,
        github: githubFields.optional(),
        maxPerHour,
      }),
      execute: async (input, ctx, via) => {
        const botId = resolveBot(store, input.bot);
        if (input.onEvent === true && (input.cron !== undefined || input.runAt !== undefined))
          throw new BotsError("invalid", agentText.routines.oneEventTrigger);
        if (
          input.onEvent !== true &&
          (input.signature !== undefined ||
            input.github !== undefined ||
            input.maxPerHour !== undefined)
        )
          throw new BotsError("invalid", agentText.routines.noFilterFields);
        const trigger = input.onEvent === true ? eventTriggerOf(input) : triggerOf(input);
        settingsOf(botId);
        const branchNote =
          store.get(botId).newChat.workplace === "branch"
            ? `\n${agentText.routines.branchWorkplace}`
            : "";
        if (trigger.type !== "event" && botId === store.botOfThread(ctx.threadId)) {
          const { name, message: instructions } = input;
          const asked = await host.chats.request(ctx.threadId, botId, {
            name,
            trigger,
            instructions,
          });
          if (asked !== null) {
            const say = asked.on ? agentText.routines.chatOn : agentText.routines.chatAsked;
            return say(name, asked.routine.id) + branchNote;
          }
        }
        const mayConfirm = await host.mayConfirm(ctx.threadId);
        if (!mayConfirm && data.openProposalsOf(store, botId) >= PROPOSALS_PER_BOT_MAX)
          throw new BotsError(
            "conflict",
            agentText.routines.tooManyProposals(PROPOSALS_PER_BOT_MAX),
          );
        const routine = data.createRoutine(
          store,
          {
            botId,
            name: input.name,
            trigger,
            message: input.message,
            enabled: false,
            proposedByThreadId: ctx.threadId,
          },
          host.now(),
        );
        const note = branchNote;
        if (isEvent(routine)) {
          if (routine.trigger.signature.scheme === "github")
            return mayConfirm
              ? agentText.routines.githubNext(routine.name, routine.id) + note
              : agentText.routines.proposed(routine.name, routine.id) + note;
          if (!mayConfirm)
            return `${agentText.routines.proposed(routine.name, routine.id)} ${agentText.routines.noAddressYet}${note}`;
          return `${agentText.routines.created(routine.name, routine.id)}\n${issue(routine, input.signature)}${note}`;
        }
        if (!mayConfirm) return agentText.routines.proposed(routine.name, routine.id) + note;
        const result = await confirmed(
          via,
          ctx,
          (signal) => confirm("create", routine, routine, () => turnedOn(routine.id), ctx, signal),
          routine,
        );
        return typeof result === "string" ? result + note : result;
      },
    }),
    tool({
      name: "routine_update",
      description: agentText.tools.routineUpdate,
      parameters: z.object({
        routine: routineId,
        name: botNameSchema.optional(),
        message: message.optional(),
        ...triggerFields,
        timezone: timezone.optional(),
        ...filterFields,
        maxPerHour,
        enable: z.literal(true).optional().describe("Turn the routine on."),
      }),
      execute: async (input, ctx, via) => {
        const before = routineOf(input.routine);
        const scheduleGiven =
          input.cron !== undefined || input.runAt !== undefined || input.timezone !== undefined;
        const filterGiven =
          input.where !== undefined || input.textContains !== undefined || input.pick !== undefined;
        let trigger: RoutineTrigger | undefined;
        if (isEvent(before)) {
          if (scheduleGiven) throw new BotsError("invalid", agentText.routines.notForEvents);
          if (filterGiven || input.maxPerHour !== undefined)
            trigger = {
              ...before.trigger,
              ...(filterGiven && {
                filter: filterOf(input, before.trigger.filter),
                setupUntil: null,
              }),
              ...(input.maxPerHour !== undefined && { maxPerHour: input.maxPerHour }),
            };
        } else {
          if (filterGiven || input.maxPerHour !== undefined)
            throw new BotsError("invalid", agentText.routines.noFilterFields);
          if (scheduleGiven) trigger = triggerOf(input);
        }
        const changes = {
          ...(input.name !== undefined && { name: input.name }),
          ...(input.message !== undefined && { message: input.message }),
          ...(trigger !== undefined && { trigger }),
        };
        // Conditions given to a routine in setup are what turns it on.
        const settingUp = isEvent(before) && before.trigger.filter === null;
        const enable =
          (input.enable === true || (settingUp && filterGiven)) &&
          (!before.enabled ||
            before.pausedReason === "failures" ||
            before.pausedReason === "configuration");
        if (enable && (trigger ?? before.trigger).type === "event" && settingUp && !filterGiven)
          throw new BotsError("conflict", agentText.routines.inSetup(before.name, before.id));
        if (Object.keys(changes).length === 0 && !enable)
          throw new BotsError("invalid", agentText.routines.nothingToChange);
        if (!(await host.mayConfirm(ctx.threadId))) {
          if (enable) throw ownerOnly("enable");
          if (trigger !== undefined) throw ownerOnly("trigger");
          const routine = store.transaction(() => {
            if (routineOf(before.id).enabled) throw ownerOnly("enabledChange");
            return data.updateRoutine(store, before.id, changes, host.now());
          });
          return agentText.routines.saved(routine.name, routine.id);
        }
        if (trigger !== undefined) validateTrigger(trigger, host.now());
        const shown = { ...before, ...changes };
        return confirmed(
          via,
          ctx,
          (signal) =>
            confirm(
              enable ? "create" : "change",
              shown,
              before,
              (settings) => {
                const routine = data.updateRoutine(
                  store,
                  before.id,
                  stamped(changes, shown, settings),
                  host.now(),
                );
                return enable
                  ? turnedOn(routine.id)
                  : agentText.routines.changed(routine.name, routine.id);
              },
              ctx,
              signal,
            ),
          before,
        );
      },
    }),
    tool({
      name: "routine_pause",
      description: agentText.tools.routinePause,
      parameters: z.object({ routine: routineId }),
      execute: async ({ routine: id }, ctx) => {
        const seen = await inChat(host, ctx.threadId);
        if (seen !== null && !seen.routines.has(id))
          throw new BotsError("not_found", agentText.routines.noRoutine(id));
        const routine = actions.turnOff(id, "agent");
        await host.chats.pausedByAgent(id);
        return agentText.routines.paused(routine.name, routine.id);
      },
    }),
    tool({
      name: "routine_delete",
      description: agentText.tools.routineDelete,
      parameters: z.object({ routine: routineId }),
      execute: async ({ routine: id }, ctx, via) => {
        const before = routineOf(id);
        if (!(await host.mayConfirm(ctx.threadId))) throw ownerOnly("delete");
        const deleted: { signature: GitHubSignature | null } = { signature: null };
        return confirmed(
          via,
          ctx,
          async (signal) => {
            const result = await confirm(
              "delete",
              before,
              before,
              () => {
                deleted.signature = gitHubSignatureOf(data.getRoutine(store, before.id));
                data.deleteRoutine(store, before.id);
                return agentText.routines.deleted(before.name, before.id);
              },
              ctx,
              signal,
            );
            const { signature } = deleted;
            if (signature === null || data.getRoutine(store, before.id) !== null) return result;
            const left = await host.github.release(before.id, signature);
            return left.length === 0 || typeof result !== "string"
              ? result
              : [result, ...leftLines(left)].join("\n");
          },
          before,
        );
      },
    }),
    tool({
      name: "routine_run_now",
      description: agentText.tools.routineRunNow,
      parameters: z.object({ routine: routineId }),
      execute: async ({ routine: id }, ctx) => {
        routineOf(id);
        if (!(await host.mayConfirm(ctx.threadId))) throw ownerOnly("runNow");
        const { routine, run } = await actions.runNow(id, "agent");
        return agentText.routines.started(routine.name, run.threadId);
      },
    }),
    tool({
      name: "routine_event_address",
      description: agentText.tools.routineEventAddress,
      parameters: z.object({ routine: routineId, signature }),
      execute: async ({ routine: id, signature: scheme }, ctx) => {
        eventRoutineOf(id);
        if (!(await host.mayConfirm(ctx.threadId))) throw ownerOnly("address");
        const routine = eventRoutineOf(id);
        if (routine.trigger.signature.scheme === "github" && scheme !== undefined) {
          const { result, left } = await host.github.leave(id, () => issue(routine, scheme));
          return [agentText.routines.addressStopped, result, ...leftLines(left)].join("\n");
        }
        const text = issue(routine, scheme);
        return routine.trigger.tokenHash === null
          ? text
          : `${agentText.routines.addressStopped}\n${text}`;
      },
    }),
    tool({
      name: "routine_events",
      description: agentText.tools.routineEvents,
      parameters: z.object({
        routine: routineId,
        values: z
          .literal(true)
          .optional()
          .describe(
            "Show the values too, cut and quoted; only in a turn the owner wrote themselves.",
          ),
      }),
      execute: async ({ routine: id, values }, ctx) => {
        const routine = eventRoutineOf(id);
        if (values === true && !(await host.mayConfirm(ctx.threadId))) throw ownerOnly("values");
        return JSON.stringify(eventsReport(store, routine, values === true, host.now()));
      },
    }),
    tool({
      name: "routine_test_filter",
      description: agentText.tools.routineTestFilter,
      parameters: z.object({ routine: routineId, ...filterFields }),
      execute: async (input, ctx) => {
        eventRoutineOf(input.routine);
        // A condition tells a field's value as well as showing it does.
        if (!(await host.mayConfirm(ctx.threadId))) throw ownerOnly("testFilter");
        const routine = eventRoutineOf(input.routine);
        const filter = filterOf(input, routine.trigger.filter);
        const samples = samplesOf(store, routine.id, host.now());
        if (samples.length === 0) return agentText.routines.goneSample;
        return JSON.stringify({
          filter,
          samples: samples.map((sample) => {
            const call = viewOf(sample.headers, sample.body, sample.contentType);
            const matches = webhookBodyFits(call.body) && matchesWebhookCall(filter, call);
            const picked = matches ? pickedData(filter, call) : [];
            return {
              receivedAt: iso(sample.receivedAt),
              matches,
              ...(matches && {
                picked: picked.map(([path]) => path),
                missing: filter.pick.filter((path) => !picked.some(([found]) => found === path)),
              }),
              ...(matches && { values: fencedLines(picked) }),
            };
          }),
        });
      },
    }),
    tool({
      name: "routine_github_connect",
      description: agentText.tools.routineGithubConnect,
      parameters: z.object({
        routine: routineId,
        repo: z.string().trim().optional().describe("The repository, owner/name."),
        events: z
          .array(z.string().trim())
          .optional()
          .describe('GitHub event names (issues, pull_request, push…) or ["*"].'),
      }),
      execute: async ({ routine: id, repo, events }, ctx) => {
        eventRoutineOf(id);
        if (!(await host.mayConfirm(ctx.threadId))) throw ownerOnly("github");
        const connected = await host.github.connect(id, {
          ...(repo !== undefined && { repo }),
          ...(events !== undefined && { events }),
        });
        return [
          agentText.github.connected(connected.repo, connected.events, connected.pinged),
          ...leftLines(connected.left),
        ].join("\n");
      },
    }),
    tool({
      name: "routine_github_redeliver",
      description: agentText.tools.routineGithubRedeliver,
      parameters: z.object({ routine: routineId }),
      execute: async ({ routine: id }) => {
        eventRoutineOf(id);
        const { asked, notAccepted, left } = await host.github.redeliver(id);
        return agentText.github.redelivered(asked, notAccepted, left);
      },
    }),
  ];
}

// A bot's own routines, for its own tasks.
export function coworkerRoutinesTool(host: RoutineToolHost): RoutineTool {
  const { store } = host;
  return tool({
    name: "bot_routines",
    description: agentText.tools.coworkerRoutines,
    parameters: z.object({}),
    execute: async (_input, ctx) => {
      const botId = host.botOfThread(ctx.threadId);
      const seen = await inChat(host, ctx.threadId);
      const describe = scheduleFormatter("en");
      const routines = data
        .routinesOf(store, botId)
        .filter(({ id }) => seen === null || seen.routines.has(id));
      return JSON.stringify({
        routines: routines.map((routine) => ({
          id: routine.id,
          name: routine.name,
          enabled: routine.enabled,
          pausedReason: routine.pausedReason,
          schedule: describe(routine.trigger),
          message: routine.message,
          nextRunAt: iso(routine.nextRunAt),
          lastRuns: data.lastRunsOf(store, routine.id, LAST_RUNS).map((run) => ({
            status: run.status,
            skipReason: run.skipReason,
            error: run.error,
            task: run.threadId,
            scheduledFor: iso(run.scheduledFor),
            finishedAt: iso(run.finishedAt),
          })),
        })),
      });
    },
  });
}
