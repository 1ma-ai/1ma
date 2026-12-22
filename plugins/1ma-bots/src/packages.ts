import { isDeepStrictEqual } from "node:util";
import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { packageText as text } from "../strings.js";
import {
  botGoalSchema,
  botNameSchema,
  botRoleSchema,
  newChatSchema,
  type Actor,
} from "./contract.js";
import { BotsError } from "./errors.js";
import { INSTRUCTIONS_MAX, LETTER_MAX, MEMORY_MAX } from "./limits.js";
import { validateTrigger } from "./routines/schedule.js";
import {
  createRoutine,
  getRoutine,
  ROUTINES_PER_BOT_MAX,
  setRoutineEnabled,
  updateRoutine,
} from "./routines/store.js";
import type { BotStore } from "./store.js";

const key = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
const grant = z.enum([
  "bot_read",
  "bot_memory_update",
  "bot_routines",
  "bot_propose_email",
  "bot_propose_webhook",
  "bot_propose_task",
  "bot_send_file",
]);
const timezone = z
  .string()
  .max(80)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
const routine = z.strictObject({
  key,
  name: botNameSchema,
  message: z.string().trim().min(1).max(LETTER_MAX),
  cron: z.string().trim().min(1).max(128),
  timezone: z.string().trim().min(1).max(80),
});
const definition = z
  .strictObject({
    format: z.literal(1),
    id: key,
    version: z.number().int().positive(),
    name: botNameSchema,
    role: botRoleSchema,
    goal: botGoalSchema,
    instructions: z.string().max(INSTRUCTIONS_MAX),
    memorySeed: z.string().max(MEMORY_MAX),
    allGroupMembers: z.boolean().optional(),
    timezone: timezone.optional(),
    approvalRules: z.strictObject({
      outward: z.enum(["disabled", "requester-or-responsible"]),
    }),
    toolGrants: z.array(grant).max(grant.options.length),
    routines: z.array(routine).max(ROUTINES_PER_BOT_MAX),
  })
  .refine(
    (value) =>
      (!value.toolGrants.some((name) => name.startsWith("bot_propose_")) ||
        value.timezone !== undefined) &&
      (!value.toolGrants.some(
        (name) => name === "bot_propose_webhook" || name === "bot_propose_email",
      ) ||
        value.approvalRules.outward === "requester-or-responsible") &&
      new Set(value.routines.map((r) => r.key)).size === value.routines.length &&
      new Set(value.toolGrants).size === value.toolGrants.length &&
      Buffer.byteLength(JSON.stringify(value)) <= 32000,
  );
type Definition = z.infer<typeof definition>;
const team: Definition = {
  format: 1,
  id: "team-assistant",
  version: 3,
  ...text.team,
  allGroupMembers: true,
  timezone: "Europe/Berlin",
  approvalRules: { outward: "requester-or-responsible" },
  toolGrants: [
    "bot_read",
    "bot_memory_update",
    "bot_propose_email",
    "bot_propose_webhook",
    "bot_propose_task",
    "bot_send_file",
  ],
  routines: [],
};
const target = z.strictObject({ botId: z.string().min(1).max(128) });
export const importInput = z.strictObject({
  package: z.union([z.literal("team-assistant"), definition]),
  newChat: newChatSchema.strict().optional(),
});
const rpcImport = importInput
  .extend({ timezone: timezone.regex(/^[a-z]/i).optional() })
  .refine((value) => value.timezone === undefined || value.package === "team-assistant");
export const packageTool = z.strictObject({
  action: z.enum(["import", "export"]),
  botId: target.shape.botId.optional(),
  package: importInput.shape.package.optional(),
  newChat: importInput.shape.newChat,
});
export const packageRpc = {
  "bots.v2.importPackage": {
    input: rpcImport,
    output: z.object({ botId: z.string(), version: z.number(), conflicts: z.array(z.string()) }),
  },
  "bots.v2.exportPackage": { input: target, output: definition },
} satisfies Record<string, PluginRpcMethodContract>;

const stored = z.strictObject({ base: definition, ids: z.record(key, z.string()) });
const schedule = (r: z.infer<typeof routine>) => ({
  type: "schedule" as const,
  cron: r.cron,
  timezone: r.timezone,
});

export function packagePolicy(state: string | null) {
  return state === null ? undefined : stored.parse(JSON.parse(state)).base;
}

export function packages(store: BotStore, now: () => number) {
  const read = (botId: string) => {
    const row = store.database
      .prepare<[string, string], { state: string | null }>(
        "SELECT package_state AS state FROM bots WHERE owner_id = ? AND id = ?",
      )
      .get(store.owner, botId);
    return row?.state == null ? null : stored.parse(JSON.parse(row.state));
  };
  const exportPackage = (botId: string) => {
    const data = read(botId);
    if (!data) throw new BotsError("not_found", text.noPackage);
    return data.base;
  };
  const install = (input: z.infer<typeof rpcImport>, actor: Actor) =>
    store.transaction(() => {
      const next = definition.parse(
        input.package === "team-assistant"
          ? { ...team, timezone: input.timezone ?? team.timezone }
          : input.package,
      );
      const at = now();
      for (const r of next.routines) validateTrigger(schedule(r), at);
      const row = store.database
        .prepare<[string, string], { bot_id: string }>(
          "SELECT id AS bot_id FROM bots WHERE owner_id = ? AND package_id = ?",
        )
        .get(store.owner, next.id);
      const bot =
        row === undefined
          ? store.create({ name: next.name, newChat: input.newChat })
          : store.get(row.bot_id);
      const previous = read(bot.id);
      const base = previous?.base;
      const conflicts: string[] = [];
      const result = { botId: bot.id, version: next.version, conflicts };
      if (base && next.version <= base.version) {
        if (isDeepStrictEqual(base, next)) return result;
        throw new BotsError("conflict", text.version);
      }
      const merge = <T>(path: string, old: T | undefined, current: T, incoming: T): T => {
        if (old === undefined || isDeepStrictEqual(current, old)) return incoming;
        if (!isDeepStrictEqual(old, incoming) && !isDeepStrictEqual(current, incoming))
          conflicts.push(path);
        return current;
      };
      store.update({
        botId: bot.id,
        expectedRevision: bot.revision,
        name: merge("name", base?.name, bot.name, next.name),
        role: merge("role", base?.role, bot.role, next.role),
        instructions: merge(
          "instructions",
          base?.instructions,
          bot.instructions,
          next.instructions,
        ),
        goal: merge("goal", base?.goal, bot.goal ?? "", next.goal),
        memory: merge("memorySeed", base?.memorySeed, bot.memory, next.memorySeed),
        ...(base === undefined && { reach: [] }),
      });
      const ids: Record<string, string> = {};
      for (const old of base?.routines ?? []) {
        const path = `routines.${old.key}`;
        const incoming = next.routines.find((r) => r.key === old.key);
        const id = previous?.ids[old.key];
        const current = id === undefined ? null : getRoutine(store, id);
        if (!current || current.botId !== bot.id || current.trigger.type !== "schedule") {
          if (incoming && !isDeepStrictEqual(old, incoming)) conflicts.push(path);
          continue;
        }
        if (!incoming) {
          // Retiring a schedule preserves its run history and any local changes.
          if (
            current.name !== old.name ||
            current.message !== old.message ||
            !isDeepStrictEqual(current.trigger, schedule(old))
          )
            conflicts.push(path);
          else if (current.enabled) setRoutineEnabled(store, current.id, false, at);
          continue;
        }
        ids[old.key] = current.id;
        const name = merge(path + ".name", old.name, current.name, incoming.name);
        const message = merge(path + ".message", old.message, current.message, incoming.message);
        const trigger = merge(
          path + ".schedule",
          schedule(old),
          current.trigger,
          schedule(incoming),
        );
        const changed = !isDeepStrictEqual(trigger, current.trigger);
        if (name !== current.name || message !== current.message || changed)
          updateRoutine(store, current.id, { name, message, ...(changed && { trigger }) }, at);
      }
      for (const item of next.routines) {
        if (base?.routines.some((r) => r.key === item.key)) continue;
        ids[item.key] = createRoutine(
          store,
          {
            botId: bot.id,
            name: item.name,
            message: item.message,
            trigger: schedule(item),
            enabled: false,
          },
          at,
        ).id;
      }
      store.database
        .prepare("UPDATE bots SET package_id=?, package_state=? WHERE owner_id=? AND id=?")
        .run(next.id, JSON.stringify({ base: next, ids }), store.owner, bot.id);
      store.record({
        botId: bot.id,
        kind: base ? "bot.updated" : "bot.created",
        actor,
        detail: { packageId: next.id, version: next.version, conflicts },
      });
      return result;
    });
  return { install, exportPackage, policy: (botId: string) => read(botId)?.base };
}
