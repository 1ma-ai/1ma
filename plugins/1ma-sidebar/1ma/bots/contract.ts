import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  CAPABILITIES_MAX,
  CAPABILITY_PATTERN,
  FIRST_MESSAGE_MAX,
  GOAL_MAX,
  INSTRUCTIONS_MAX,
  MEMORY_MAX,
  NAME_MAX,
  REACH_MAX,
  ROLE_MAX,
  BOTS_MAX,
  SECTION_NAME_MAX,
  SECTIONS_MAX,
  THREAD_IDS_MAX,
} from "./limits.js";

// The look of a bot, after bloub (MIT, see THIRD_PARTY_NOTICES.md): a
// body shape, the eyes' expression, a colour and how much it moves at rest.
export const SHAPES = [
  "circle",
  "pebble",
  "squircle",
  "capsule",
  "triangle",
  "hexagon",
  "cloud",
  "droplet",
] as const;
export const EXPRESSIONS = [
  "neutral",
  "attentive",
  "happy",
  "curious",
  "surprised",
  "excited",
  "laughing",
  "proud",
  "shy",
  "confused",
  "suspicious",
  "unimpressed",
  "sleepy",
  "sad",
  "scared",
  "angry",
] as const;
export const MOTIONS = ["calm", "lively", "still"] as const;
export const COLORS = [
  "#7c6cf0",
  "#8b5cf6",
  "#e152b0",
  "#d6457a",
  "#e8483f",
  "#f08a24",
  "#f0b429",
  "#8b5e3c",
  "#3ecf8e",
  "#1f9e7a",
  "#2fbfa0",
  "#3b93f0",
  "#2f8fd8",
  "#c49a1a",
] as const;
const colorSchema = z.string().regex(/^#[0-9a-f]{6}$/);

export const lookSchema = z.object({
  shape: z.enum(SHAPES),
  expression: z.enum(EXPRESSIONS),
  color: colorSchema,
  motion: z.enum(MOTIONS),
});
export type Look = z.infer<typeof lookSchema>;
export type Shape = Look["shape"];
export type Expression = Look["expression"];

// The look as a 1ma-sidebar released before looks draws it: four shapes and
// four faces. 1ma-bots sends the nearest of them beside the look.
export const LEGACY_SHAPES = ["circle", "squircle", "blob", "pill"] as const;
export const LEGACY_FACES = ["calm", "happy", "focused", "curious"] as const;
export const appearanceSchema = z.object({
  shape: z.enum(LEGACY_SHAPES),
  face: z.enum(LEGACY_FACES),
  color: colorSchema,
});
export type Appearance = z.infer<typeof appearanceSchema>;

const singleLine = (schema: z.ZodString) =>
  schema.regex(/^[^\p{Cc}]*$/u, "One line of text without control characters");
export const botNameSchema = singleLine(z.string().trim().min(1).max(NAME_MAX));
export const botRoleSchema = singleLine(z.string().trim().max(ROLE_MAX));
const name = botNameSchema;
const role = botRoleSchema;
const instructions = z.string().max(INSTRUCTIONS_MAX);
export const botGoalSchema = z.string().trim().max(GOAL_MAX);
const capabilities = z.array(z.string().regex(CAPABILITY_PATTERN)).max(CAPABILITIES_MAX);

const chatFields = {
  providerId: z.string().optional(),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().optional(),
  permissionMode: z.enum(["accept-edits", "auto", "full"]).optional(),
  environment: z
    .object({
      type: z.literal("provider"),
      environmentProviderId: z.string(),
      machine: z
        .discriminatedUnion("type", [
          z.object({ type: z.literal("existing"), hostId: z.string() }),
          z.object({
            type: z.literal("new"),
            machineProviderId: z.string(),
            inputs: z.json(),
          }),
        ])
        .optional(),
      inputs: z.json(),
    })
    .optional(),
};

// How the bot's last conversation was started.
export const chatDefaultsSchema = z.object({ projectId: z.string().nullable(), ...chatFields });
export type ChatDefaults = z.infer<typeof chatDefaultsSchema>;

export const WORKPLACES = ["folder", "branch"] as const;

// The owner's settings for the bot's new conversations; a field left out is
// taken from the bot's last conversation.
export const newChatSchema = z.object({
  projectId: z.string().optional(),
  execution: z
    .object({
      providerId: z.string().min(1),
      model: z.string().min(1),
      reasoningLevel: z.string().min(1),
      serviceTier: z.string().optional(),
    })
    .optional(),
  permissionMode: chatFields.permissionMode,
  workplace: z.enum(WORKPLACES).optional(),
  firstMessage: z.string().trim().min(1).max(FIRST_MESSAGE_MAX).optional(),
});
export type NewChat = z.infer<typeof newChatSchema>;

// What a new conversation opens with: the settings over the last conversation.
export const chatStartSchema = z.object({
  projectId: z.string().optional(),
  ...chatFields,
  firstMessage: z.string().optional(),
});
export type ChatStart = z.infer<typeof chatStartSchema>;

// A conversation's place in its bot; position orders the bot's conversations.
export const botMemberSchema = z.object({
  botId: z.string(),
  startedFromBot: z.boolean(),
  completed: z.boolean(),
  position: z.number(),
  // New each time the conversation joins a bot, the same bot included.
  assignment: z.string(),
});
export type BotMember = z.infer<typeof botMemberSchema>;

export const botThreadSchema = botMemberSchema
  .omit({ botId: true })
  .extend({ threadId: z.string() });
export type BotThread = z.infer<typeof botThreadSchema>;

export const botSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  role: z.string(),
  appearance: appearanceSchema,
  // A 1ma-bots released before looks leaves it out.
  look: lookSchema.optional(),
  capabilities: z.array(z.string()),
  hidden: z.boolean(),
  // The owner's section; null is the main one, drawn without a header. A
  // 1ma-bots released before sections leaves it out.
  sectionId: z.string().nullable().optional(),
});
export type BotSummary = z.infer<typeof botSummarySchema>;

export const sectionNameSchema = singleLine(z.string().trim().min(1).max(SECTION_NAME_MAX));
export const botSectionSchema = z.object({ id: z.string(), name: z.string() });
export type BotSection = z.infer<typeof botSectionSchema>;

// Where each bot stands: the sections in their order, and the bots in theirs
// with the section each one is in.
export const arrangementSchema = z.object({
  sectionIds: z.array(z.string()).max(SECTIONS_MAX),
  bots: z.array(z.object({ botId: z.string(), sectionId: z.string().nullable() })).max(BOTS_MAX),
});
export type Arrangement = z.infer<typeof arrangementSchema>;

export const botDetailSchema = botSummarySchema.extend({
  reach: z.array(z.string()).nullable(),
  conversations: z.number().int(),
  // The owner's goal for the bot; empty when none. A 1ma-bots released
  // before goals leaves it out.
  goal: z.string().optional(),
  instructions: z.string(),
  memory: z.string(),
  memorySha256: z.string(),
  defaults: chatDefaultsSchema.nullable(),
  newChat: newChatSchema,
  start: chatStartSchema,
  revision: z.number().int(),
});
export type BotDetail = z.infer<typeof botDetailSchema>;

// What bots.v1 answers: a 1ma-sidebar released before this one reads all of a
// bot and its conversations at once.
export const releasedBotSchema = botSummarySchema.extend({
  avatar: z.string(),
  reach: z.array(z.string()).nullable(),
  threads: z.array(botThreadSchema.omit({ position: true })),
});
export type ReleasedBot = z.infer<typeof releasedBotSchema>;

export const releasedDetailSchema = releasedBotSchema.extend(
  botDetailSchema.pick({
    instructions: true,
    memory: true,
    memorySha256: true,
    defaults: true,
    revision: true,
  }).shape,
);
export type ReleasedDetail = z.infer<typeof releasedDetailSchema>;

export const actorSchema = z.object({
  kind: z.enum(["owner", "agent", "plugin", "system", "routine"]),
  id: z.string().nullable(),
});
export type Actor = z.infer<typeof actorSchema>;

export const botEventSchema = z.object({
  id: z.number().int(),
  at: z.number(),
  kind: z.string(),
  actor: actorSchema,
  detail: z.record(z.string(), z.unknown()),
});
export type BotEvent = z.infer<typeof botEventSchema>;

const botId = z.object({ botId: z.string() });
const threadId = z.object({ threadId: z.string() });
const keys = z.object({ keys: z.array(z.string()).max(THREAD_IDS_MAX) });
const ok = z.object({ ok: z.literal(true) });
// GitHub webhooks 1ma could not remove, by repository, with GitHub's reason.
const gitHubLeft = z.array(z.object({ repo: z.string(), reason: z.string() }));

// What a read shows; the store marks the same names stale where it writes.
export const tags = {
  bots: "bots",
  bot: (id: string) => `bot:${id}`,
  // The bot's conversations together: which there are, their order and state.
  conversations: (id: string) => `conversations:${id}`,
  // Each conversation of the bot by itself.
  members: (id: string) => `members:${id}`,
  thread: (id: string) => `thread:${id}`,
  events: (id: string) => `events:${id}`,
  routines: "routines",
};

export const createBotInput = z.object({
  name,
  role: role.optional(),
  appearance: appearanceSchema.optional(),
  look: lookSchema.optional(),
  capabilities: capabilities.optional(),
  goal: botGoalSchema.optional(),
  instructions: instructions.optional(),
  newChat: newChatSchema.optional(),
});
export type CreateBotInput = z.infer<typeof createBotInput>;

export const updateBotInput = z.object({
  botId: z.string(),
  expectedRevision: z.number().int(),
  name: name.optional(),
  role: role.optional(),
  appearance: appearanceSchema.optional(),
  look: lookSchema.optional(),
  capabilities: capabilities.optional(),
  goal: botGoalSchema.optional(),
  instructions: instructions.optional(),
  memory: z.string().max(MEMORY_MAX).optional(),
  hidden: z.boolean().optional(),
  reach: z.array(z.string()).max(REACH_MAX).nullable().optional(),
  newChat: newChatSchema.optional(),
  clearDefaults: z.literal(true).optional(),
  sectionId: z.string().nullable().optional(),
});
export type UpdateBotInput = z.infer<typeof updateBotInput>;

export const startThreadInput = z.object({
  botId: z.string(),
  request: z.record(z.string(), z.unknown()),
});

// What the window showed when the owner acted. Anything else by the time of the
// write is a conflict (the table in docs/plan/2026-11-14-1ma-bots-and-sidebar-design.md).
const seenAssignment = z.object({ botId: z.string(), assignment: z.string() });
export type Assignment = z.infer<typeof seenAssignment>;

const seenThread = z.object({
  threadId: z.string(),
  // Its parent in bb, which the bot's tree may not show.
  parentThreadId: z.string().nullable(),
  // The conversation and the ones it is drawn under, nearest first, each with its
  // place in the bot and its mark. A sub-thread an agent made has no place.
  branch: z.array(
    z.object({
      threadId: z.string(),
      assignment: z.string().nullable(),
      completed: z.boolean(),
    }),
  ),
});
export type SeenThread = z.infer<typeof seenThread>;

// shownDone: drawn in Done, not among the open conversations.
const seenRow = seenThread.extend({ shownDone: z.boolean() });
export type SeenRow = z.infer<typeof seenRow>;

export const moveThreadsInput = z.object({
  botId: z.string(),
  sources: z.array(seenRow).min(1),
  // inside: under the target, which changes no order.
  target: seenRow.extend({ placement: z.enum(["before", "after", "inside"]) }),
  // Whether the moved conversations and the target were drawn under the ones
  // above them. Otherwise only the order changes.
  levelShown: z.boolean(),
});
export type MoveThreadsInput = z.infer<typeof moveThreadsInput>;

export const moveToTopInput = z.object({ botId: z.string(), thread: seenRow });
export type MoveToTopInput = z.infer<typeof moveToTopInput>;

// A place in a bot's order, as long as that order is the one it was read from.
const cursorSchema = z.object({ order: z.number().int(), position: z.number() });
export type Cursor = z.infer<typeof cursorSchema>;

const assignInput = z.object({
  threadId: z.string(),
  botId: z.string().nullable(),
  place: z.enum(["first", "last"]).optional(),
});
export type AssignInput = z.infer<typeof assignInput>;
const assignOutput = z.object({ botId: z.string().nullable(), startedFromBot: z.boolean() });

// A new conversation of the bot without a person: its own fields, and the
// message instead of its first message.
export const launchInput = z.object({
  botId: z.string(),
  message: z.string().trim().min(1).optional(),
});

export const PAUSED_REASONS = ["configuration", "failures", "coworker-hidden"] as const;
export const RUN_STATUSES = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "skipped",
  "timed_out",
] as const;

// A routine as the owner's pages show it. now: its open run, if any;
// waiting is a run whose task asks the owner something.
export const routineSummarySchema = z.object({
  id: z.string(),
  botId: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  pausedReason: z.enum(PAUSED_REASONS).nullable(),
  proposed: z.boolean(),
  schedule: z.string(),
  project: z.string().nullable(),
  nextRunAt: z.number().nullable(),
  now: z.enum(["queued", "running", "waiting"]).nullable(),
  onEvent: z.boolean(),
  inSetup: z.boolean(),
  lastEventAt: z.number().nullable(),
});
export type RoutineSummary = z.infer<typeof routineSummarySchema>;

export const routineRunSchema = z.object({
  id: z.string(),
  status: z.enum(RUN_STATUSES),
  skipReason: z.string().nullable(),
  error: z.string().nullable(),
  threadId: z.string().nullable(),
  at: z.number(),
  startedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type RoutineRunSummary = z.infer<typeof routineRunSchema>;

// What an event routine's page shows: never its address, key or values.
export const routineEventsSchema = z.object({
  // Until when test events are taken; null when they are not.
  setupUntil: z.number().nullable(),
  conditions: z.string(),
  fields: z.array(z.string()),
  maxPerHour: z.number().int(),
  addressIssuedAt: z.number().nullable(),
  signature: z.enum(["none", "made", "imported", "github"]),
  github: z.object({ repo: z.string(), events: z.array(z.string()) }).nullable(),
  recent: z.array(
    z.object({
      id: z.string(),
      at: z.number(),
      opened: z.boolean(),
      run: routineRunSchema.nullable(),
      batch: z.number().int(),
    }),
  ),
  today: z.object({
    filtered: z.number().int(),
    duplicate: z.number().int(),
    over: z.number().int(),
  }),
  samples: z.array(
    z.object({
      id: z.string(),
      at: z.number(),
      contentType: z.string(),
      size: z.number().int(),
      fields: z.number().int(),
    }),
  ),
  samplesMax: z.number().int(),
});
export type RoutineEvents = z.infer<typeof routineEventsSchema>;

export const routineDetailSchema = routineSummarySchema.extend({
  message: z.string(),
  model: z.string().nullable(),
  timeLimitMinutes: z.number().int(),
  runs: z.array(routineRunSchema),
  events: routineEventsSchema.nullable(),
});
export type RoutineDetail = z.infer<typeof routineDetailSchema>;

const routineId = z.object({ routineId: z.string() });

// Reads of panels released before bots.v2. They declare no tags.
export const RELEASED_READS = ["bots.v1.list", "bots.v1.forThread", "bots.v1.get"] as const;

export const botsReads = {
  "bots.v1.list": {
    input: z.object({}),
    output: z.object({ bots: z.array(releasedBotSchema) }),
  },
  "bots.v1.forThread": {
    input: threadId,
    output: z.object({ botId: z.string(), capabilities: z.array(z.string()) }).nullable(),
  },
  "bots.v1.get": { input: botId, output: releasedDetailSchema },
  "bots.v1.events": {
    input: z.object({ botId: z.string(), limit: z.number().int().min(1).max(200).optional() }),
    output: z.object({ events: z.array(botEventSchema) }),
    tags: (input: z.infer<typeof botId>) => [tags.events(input.botId)],
  },
  "bots.v2.list": {
    input: z.object({}),
    // A 1ma-bots released before sections sends none.
    output: z.object({
      bots: z.array(botSummarySchema),
      sections: z.array(botSectionSchema).optional(),
    }),
    tags: () => [tags.bots],
  },
  "bots.v2.forThreads": {
    input: keys,
    output: z.record(z.string(), botMemberSchema.nullable()),
    keyTags: (key: string, member: BotMember | null) => [
      tags.thread(key),
      ...(member === null ? [] : [tags.members(member.botId)]),
    ],
  },
  // A page of the bot's conversations in its order, or from its end: those
  // beyond `after`. Another order by now is a conflict: start from the beginning.
  "bots.v2.threads": {
    input: z.object({
      botId: z.string(),
      from: z.enum(["first", "last"]).optional(),
      after: cursorSchema.optional(),
      limit: z.number().int().min(1).max(THREAD_IDS_MAX).optional(),
    }),
    output: z.object({ threads: z.array(botThreadSchema), next: cursorSchema.nullable() }),
    tags: (input: z.infer<typeof botId>) => [tags.conversations(input.botId)],
  },
  "bots.v2.get": {
    input: botId,
    output: botDetailSchema,
    tags: (input: z.infer<typeof botId>) => [
      tags.bot(input.botId),
      tags.conversations(input.botId),
    ],
  },
  // What the bot's agents are told, word for word.
  "bots.v2.instructions": {
    input: botId,
    output: z.object({ text: z.string() }),
    tags: (input: z.infer<typeof botId>) => [tags.bot(input.botId), tags.bots],
  },
  // The main conversations of many bots, for showing: they may be behind by one change.
  "bots.v2.mains": {
    input: keys,
    output: z.record(z.string(), z.string().nullable()),
    keyTags: (key: string) => [tags.conversations(key)],
  },
  // The conversation a click on the bot opens; null when a click starts a new one.
  "bots.v2.main": {
    input: botId,
    output: z.object({ threadId: z.string().nullable() }),
  },
  "bots.v2.routines": {
    // One bot's routines, all of them, when botId is given.
    input: z.object({ botId: z.string().optional() }),
    output: z.object({ routines: z.array(routineSummarySchema), total: z.number().int() }),
    tags: () => [tags.routines, tags.bots],
  },
  "bots.v2.routine": {
    input: routineId,
    output: routineDetailSchema,
    tags: () => [tags.routines, tags.bots],
  },
} as const satisfies Record<string, PluginRpcMethodContract>;

// Every method here has a row in the plan's table.
export const botsWrites = {
  "bots.v1.create": { input: createBotInput, output: releasedDetailSchema },
  "bots.v1.update": { input: updateBotInput, output: releasedDetailSchema },
  "bots.v1.remove": { input: botId, output: ok.extend({ left: gitHubLeft }) },
  "bots.v1.setHidden": {
    input: z.object({ botId: z.string(), hidden: z.boolean() }),
    output: ok,
  },
  "bots.v1.startThread": { input: startThreadInput, output: threadId },
  // What the 1ma-sidebar released before bots.v2 sends. It tells nothing of what
  // it showed, so these act on what there is when they arrive.
  "bots.v1.assign": { input: assignInput, output: assignOutput },
  "bots.v1.setCompleted": {
    input: z.object({ threadId: z.string(), completed: z.boolean() }),
    output: ok,
  },
  "bots.v2.create": { input: createBotInput, output: botDetailSchema },
  "bots.v2.update": { input: updateBotInput, output: botDetailSchema },
  "bots.v2.assign": {
    input: assignInput.extend({ seen: seenAssignment.nullable() }),
    output: assignOutput,
  },
  "bots.v2.setCompleted": {
    input: z.object({ botId: z.string(), thread: seenThread, completed: z.boolean() }),
    output: ok,
  },
  "bots.v2.moveThreads": { input: moveThreadsInput, output: ok },
  // First under its own parent.
  "bots.v2.moveToTop": { input: moveToTopInput, output: ok },
  "bots.v2.reorderBots": {
    input: z.object({ botIds: z.array(z.string()), seen: z.array(z.string()) }),
    output: ok,
  },
  "bots.v2.launch": { input: launchInput, output: threadId },
  "bots.v2.createSection": {
    input: z.object({ name: sectionNameSchema }),
    output: botSectionSchema,
  },
  "bots.v2.renameSection": {
    input: z.object({ sectionId: z.string(), name: sectionNameSchema }),
    output: ok,
  },
  // Its bots go to the main section, in their order.
  "bots.v2.removeSection": { input: z.object({ sectionId: z.string() }), output: ok },
  // The arrangement after a drag, and the one the window showed: anything else
  // by then is a conflict.
  "bots.v2.arrange": {
    input: z.object({ arrangement: arrangementSchema, seen: arrangementSchema }),
    output: ok,
  },
} as const satisfies Record<string, PluginRpcMethodContract>;

// The owner's own acts on a routine, without a card; each reads the routine
// again on the server (docs/plan/2026-12-08-coworker-routines-and-events.md).
export const routineWrites = {
  "bots.v2.setRoutineEnabled": {
    input: routineId.extend({ enabled: z.boolean() }),
    output: ok,
  },
  "bots.v2.runRoutine": {
    input: routineId,
    output: z.object({ threadId: z.string().nullable() }),
  },
  "bots.v2.removeRoutine": { input: routineId, output: ok.extend({ left: gitHubLeft }) },
  // A new address for an event routine, shown this once; the old one stops.
  "bots.v2.newRoutineAddress": {
    input: routineId,
    // A GitHub routine's address goes into GitHub: none is shown.
    output: z.object({
      address: z.string().nullable(),
      key: z.string().nullable(),
      left: gitHubLeft,
    }),
  },
  // The sender's own signing key; it is never shown again.
  "bots.v2.setRoutineSenderKey": {
    input: routineId.extend({ key: z.string().max(200) }),
    output: ok,
  },
} as const satisfies Record<string, PluginRpcMethodContract>;

export const botsRpc = { ...botsReads, ...botsWrites, ...routineWrites };
