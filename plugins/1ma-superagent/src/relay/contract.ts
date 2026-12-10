import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const RELAY_PROTOCOL = 1;
export const RELAY_METHOD = "relay.v1.exchange";
export const MAX_READ = 5_000;
export const MAX_WAITS = 200;
export const MAX_ITEMS = 50;
export const MAX_ACKS = 500;
export const MAX_METADATA_BYTES = 64 * 1024;
export const METADATA_BUDGET_BYTES = 4 * 1024 * 1024;
const MAX_THREADS = 20_000;

// Limits count the UTF-8 bytes of the JSON, as it travels.
export const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");

const threadId = z.string().regex(/^thr_[A-Za-z0-9_-]{1,100}$/);
const text = (max: number) => z.string().max(max);
const nullableText = (max: number) => text(max).nullable();

const threadSchema = z.object({
  threadId,
  projectId: text(200),
  environmentId: nullableText(200),
  title: nullableText(2_000),
  providerId: text(200),
  status: text(100),
  hidden: z.boolean(),
  parentThreadId: nullableText(200),
  originPluginId: nullableText(200),
  updatedAt: z.number(),
  queuedWork: text(100),
  hasPendingInteraction: z.boolean(),
});

export const relaySnapshotSchema = z.object({
  observedAt: z.number(),
  completeness: z.enum(["complete", "partial", "failed"]),
  error: text(2_000).optional(),
  items: z.object({
    threads: z.array(threadSchema).max(MAX_THREADS),
    environments: z
      .array(
        z.object({
          environmentId: text(200),
          projectId: text(200),
          branch: nullableText(1_000),
        }),
      )
      .max(MAX_THREADS),
    projects: z
      .array(z.object({ projectId: text(200), gitRemoteUrl: nullableText(2_000) }))
      .max(MAX_THREADS),
  }),
});

const waitSchema = z.object({
  retry: z.boolean(),
  waitingOn: z.object({ kind: text(100), pluginId: text(200).optional() }).nullable(),
});

const metadataSchema = z
  .unknown()
  .refine((value) => jsonBytes(value) <= MAX_METADATA_BYTES, "metadata over 64 KiB");

export const exchangeSchema = z.object({
  protocol: z.number().int(),
  server: text(100),
  token: text(1_000),
  // The control this caller last heard from; acks for any other control are ignored.
  control: text(100).nullable(),
  snapshot: relaySnapshotSchema,
  metadata: z.object({
    read: z.array(threadId).max(MAX_READ),
    // A row names its thread's project and provider: the thread may be missing from the snapshot.
    rows: z
      .array(
        z.object({
          threadId,
          projectId: text(200),
          providerId: text(200),
          metadata: metadataSchema,
        }),
      )
      .max(MAX_READ)
      .refine(
        (rows) =>
          rows.reduce((sum, row) => sum + jsonBytes(row.metadata), 0) <= METADATA_BUDGET_BYTES,
        "metadata over 4 MiB",
      ),
  }),
  dirty: z.array(z.object({ threadId, changedAt: z.number().int() })).max(MAX_READ),
  models: z.array(z.object({ threadId, model: text(200) })).max(MAX_READ),
  waits: z.array(z.object({ threadId, waits: z.array(waitSchema).max(100) })).max(MAX_WAITS),
  acks: z
    .array(z.object({ seq: z.number().int().positive(), result: z.enum(["done", "missing"]) }))
    .max(MAX_ACKS),
});
export type Exchange = z.infer<typeof exchangeSchema>;

export const ticketValueSchema = z.object({ head: text(100), attemptId: text(200) }).nullable();

export const itemSchema = z.discriminatedUnion("kind", [
  z.object({
    seq: z.number().int().positive(),
    threadId,
    kind: z.literal("ticket"),
    // Only a release ticket: the control never writes a thread's claims or replies.
    key: z
      .string()
      .regex(/^release\.[A-Za-z0-9._-]{1,100}\/[A-Za-z0-9._-]{1,100}#[1-9][0-9]{0,9}$/),
    ticket: ticketValueSchema,
    // With a removal: the attempt whose ticket it takes away; a ticket of any other stays.
    removes: text(200).nullable(),
  }),
  z.object({
    seq: z.number().int().positive(),
    threadId,
    kind: z.literal("message"),
    messageId: text(200),
    text: text(100_000),
  }),
]);
export type RelayItem = z.infer<typeof itemSchema>;

export const answerSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    protocol: z.literal(RELAY_PROTOCOL),
    control: text(100),
    // Changes when the control enrolls this caller again: the caller then sends every thread it
    // wrote metadata for, since the control may hold nothing of it.
    enrollment: text(100),
    want: z.array(threadId).max(MAX_READ),
    dirtyRead: z.array(z.object({ threadId, changedAt: z.number().int() })).max(MAX_READ),
    items: z.array(itemSchema).max(MAX_ITEMS),
  }),
  z.object({
    ok: z.literal(false),
    refusal: z.enum(["unauthorized", "protocol", "not_relay"]),
    // With "protocol": the version the control speaks.
    supported: z.number().int().optional(),
  }),
]);
export type Answer = z.infer<typeof answerSchema>;

export const relayRpcContract = {
  [RELAY_METHOD]: { input: exchangeSchema, output: answerSchema },
} satisfies Record<string, PluginRpcMethodContract>;

// bb wraps every plugin RPC answer, a refusal included.
export const envelopeSchema = z.object({ ok: z.literal(true), result: answerSchema });
