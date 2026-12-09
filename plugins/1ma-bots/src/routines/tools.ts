import { isDeepStrictEqual } from "node:util";
import type {
  PluginAgentToolContext,
  PluginAgentToolResult,
  PluginInteractionRequest,
  PluginInteractionResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import { agentText, routineCard, strings } from "../../strings.js";
import { botNameSchema } from "../contract.js";
import { BotsError } from "../errors.js";
import { resolveBot } from "../letters.js";
import { DAY_MS, LETTER_MAX } from "../limits.js";
import type { BotStore } from "../store.js";
import { CARD_NO, CARD_YES, isConfirmed, ROUTINE_CARD, type RoutineCard } from "./card.js";
import { scheduleInWords } from "./describe.js";
import { validateTrigger, type RoutineTrigger } from "./schedule.js";
import { DAILY_RUNS_MAX, languageOf, RUNNING_MAX, type RoutineScheduler } from "./scheduler.js";
import * as data from "./store.js";
import type { Routine, StartSettings } from "./store.js";

export const PROPOSALS_PER_BOT_MAX = 5;
export const CARD_TIMEOUT_MS = DAY_MS;
const LISTED_MAX = 200;
const LAST_RUNS = 5;
const MESSAGE_LISTED_MAX = 300;

export const ROUTINE_TOOLS = [
  "routine_list",
  "routine_create",
  "routine_update",
  "routine_pause",
  "routine_delete",
  "routine_run_now",
] as const;

export type Via = "tool" | "terminal";

export interface RoutineToolHost {
  store: BotStore;
  now(): number;
  scheduler: RoutineScheduler;
  // A turn the owner opened by writing in a task no routine started.
  mayConfirm(threadId: string): Promise<boolean>;
  // The New tasks settings a routine of this coworker starts with; refuses
  // when one is missing.
  startSettings(botId: string): StartSettings;
  projectName(projectId: string): Promise<string>;
  pausedAll(): Promise<boolean>;
  ask(request: PluginInteractionRequest, signal?: AbortSignal): Promise<PluginInteractionResult>;
  botOfThread(threadId: string): string;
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

const OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/iu;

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

function triggerOf(input: { cron?: string; runAt?: string; timezone?: string }): RoutineTrigger {
  if ((input.cron === undefined) === (input.runAt === undefined) || input.timezone === undefined)
    throw new BotsError("invalid", agentText.routines.oneTrigger);
  if (input.cron !== undefined)
    return { type: "schedule", cron: input.cron, timezone: input.timezone };
  const runAt = OFFSET.test(input.runAt!) ? Date.parse(input.runAt!) : Number.NaN;
  if (!Number.isFinite(runAt)) throw new BotsError("invalid", agentText.routines.badRunAt);
  return { type: "once", runAt, timezone: input.timezone };
}

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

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

  return {
    routineOf,
    settingsOf,
    turnOn: (id: string, asker: Asker) =>
      store.transaction(() => {
        settingsOf(routineOf(id, asker).botId, asker);
        return data.setRoutineEnabled(store, id, true, host.now());
      }),
    turnOff: (id: string, asker: Asker) =>
      store.transaction(() => {
        routineOf(id, asker);
        return data.setRoutineEnabled(store, id, false, host.now());
      }),
    remove: (id: string, asker: Asker) =>
      store.transaction(() => {
        const routine = routineOf(id, asker);
        data.deleteRoutine(store, id);
        return routine;
      }),
    async runNow(id: string, asker: Asker) {
      const routine = routineOf(id, asker);
      settingsOf(routine.botId, asker);
      if (await host.pausedAll()) throw new BotsError("conflict", agentText.routines.pausedAll);
      const now = host.now();
      if (data.openRunOf(store, routine.id) !== null)
        throw new BotsError("conflict", agentText.routines.alreadyOpen);
      if (data.openRuns(store).length >= RUNNING_MAX)
        throw new BotsError("conflict", agentText.routines.busy(RUNNING_MAX));
      if (data.runsInLastDay(store, now) >= DAILY_RUNS_MAX)
        throw new BotsError("conflict", agentText.routines.dailyCap(DAILY_RUNS_MAX));
      const run = await host.scheduler.runNow(routineOf(id, asker));
      if (run === null) throw new BotsError("conflict", agentText.routines.alreadyOpen);
      if (run.status === "failed" || run.status === "timed_out")
        throw new BotsError("conflict", run.error ?? agentText.routines.alreadyOpen);
      return { routine, run };
    },
  };
}

export function routineTools(host: RoutineToolHost): RoutineTool[] {
  const { store } = host;
  const actions = routineActions(host);
  const { routineOf, settingsOf } = actions;

  const ownerOnly = (action: keyof typeof agentText.routines.actions) =>
    new BotsError("forbidden", agentText.routines.ownerOnly(agentText.routines.actions[action]));

  const listed = (routine: Routine, full: boolean) => ({
    id: routine.id,
    coworker: { id: routine.botId, name: store.find(routine.botId)?.name ?? null },
    name: routine.name,
    enabled: routine.enabled,
    pausedReason: routine.pausedReason,
    proposedByTask: routine.proposedByThreadId,
    schedule: scheduleInWords(routine.trigger, "en"),
    trigger: routine.trigger,
    message:
      full || routine.message.length <= MESSAGE_LISTED_MAX
        ? routine.message
        : `${routine.message.slice(0, MESSAGE_LISTED_MAX)}…`,
    nextRunAt: iso(routine.nextRunAt),
    lastRunAt: iso(routine.lastRunAt),
  });

  // The owner answers on a card in the calling task; the routine `shown` is
  // what runs once they agree, and `act` applies it to the routine as it was
  // when the card opened.
  const confirm = async (
    kind: CardKind,
    shown: Routine,
    before: Routine,
    act: () => string,
    ctx: PluginAgentToolContext,
    signal: AbortSignal | undefined,
  ): Promise<PluginAgentToolResult> => {
    const language = languageOf(`${shown.name}\n${shown.message}`);
    const texts = routineCard[language];
    const settings = settingsOf(shown.botId);
    const details = [
      store.get(shown.botId).name,
      scheduleInWords(shown.trigger, language),
      await host.projectName(settings.projectId),
      settings.model,
      settings.permissionMode,
    ].join(" · ");
    const card: RoutineCard = {
      prompt: texts[kind].title(shown.name),
      shortLabel: texts.shortLabel,
      options: [
        {
          value: CARD_YES,
          label: texts[kind].yes,
          description: `${details}. ${texts.task}: ${shown.message}`,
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
        return act();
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

  return [
    tool({
      name: "routine_list",
      description: agentText.tools.routineList,
      parameters: z.object({
        coworker: z.string().trim().min(1).optional().describe("A coworker's id or name."),
      }),
      execute: ({ coworker }) => {
        if (coworker !== undefined) {
          const botId = resolveBot(store, coworker);
          return JSON.stringify({
            routines: data.routinesOf(store, botId).map((routine) => listed(routine, true)),
          });
        }
        const { routines, total } = data.allRoutines(store, LISTED_MAX);
        const note = agentText.routines.listed(routines.length, total);
        return JSON.stringify({
          routines: routines.map((routine) => listed(routine, false)),
          ...(note !== "" && { note }),
        });
      },
    }),
    tool({
      name: "routine_create",
      description: agentText.tools.routineCreate,
      parameters: z.object({
        coworker: z.string().trim().min(1).describe("The coworker's id or name."),
        name: botNameSchema.describe("A short name the owner recognises."),
        message: message.describe("Everything the routine's task is told."),
        ...triggerFields,
        timezone,
      }),
      execute: async (input, ctx, via) => {
        const botId = resolveBot(store, input.coworker);
        const trigger = triggerOf(input);
        settingsOf(botId);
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
        const note =
          store.get(botId).newChat.workplace === "branch"
            ? `\n${agentText.routines.branchWorkplace}`
            : "";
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
        enable: z.literal(true).optional().describe("Turn the routine on."),
      }),
      execute: async (input, ctx, via) => {
        const before = routineOf(input.routine);
        const trigger =
          input.cron === undefined && input.runAt === undefined && input.timezone === undefined
            ? undefined
            : triggerOf(input);
        const changes = {
          ...(input.name !== undefined && { name: input.name }),
          ...(input.message !== undefined && { message: input.message }),
          ...(trigger !== undefined && { trigger }),
        };
        const enable =
          input.enable === true &&
          (!before.enabled ||
            before.pausedReason === "failures" ||
            before.pausedReason === "configuration");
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
              () => {
                const routine = data.updateRoutine(store, before.id, changes, host.now());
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
      execute: ({ routine: id }) => {
        const routine = actions.turnOff(id, "agent");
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
        return confirmed(
          via,
          ctx,
          (signal) =>
            confirm(
              "delete",
              before,
              before,
              () => {
                data.deleteRoutine(store, before.id);
                return agentText.routines.deleted(before.name, before.id);
              },
              ctx,
              signal,
            ),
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
  ];
}

// A coworker's own routines, for its own tasks.
export function coworkerRoutinesTool(host: RoutineToolHost): RoutineTool {
  const { store } = host;
  return tool({
    name: "coworker_routines",
    description: agentText.tools.coworkerRoutines,
    parameters: z.object({}),
    execute: (_input, ctx) => {
      const botId = host.botOfThread(ctx.threadId);
      return JSON.stringify({
        routines: data.routinesOf(store, botId).map((routine) => ({
          id: routine.id,
          name: routine.name,
          enabled: routine.enabled,
          pausedReason: routine.pausedReason,
          schedule: scheduleInWords(routine.trigger, "en"),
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
