import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const bytes = z.number().int().nonnegative();

/** The budget of a memory group around the machine's own, as whatever runs the machine publishes it. */
export const outerBudgetSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("absent") }).strict(),
  z.object({ state: z.literal("unavailable") }).strict(),
  z.object({ state: z.literal("ok"), freeBytes: bytes }).strict(),
]);

export type OuterBudget = z.infer<typeof outerBudgetSchema>;

export const memoryReadingSchema = z.discriminatedUnion("supported", [
  z.object({ supported: z.literal(false) }).strict(),
  z
    .object({
      supported: z.literal(true),
      cgroup: z.object({ limitBytes: bytes, workingSetBytes: bytes }).strict().nullable(),
      machineAvailableBytes: bytes.nullable(),
      pressureFullAvg10: z.number().min(0).max(100).nullable(),
      outer: outerBudgetSchema,
    })
    .strict(),
]);

export type MemoryReading = z.infer<typeof memoryReadingSchema>;

export const memoryHostContract = {
  readMemory: { input: z.null(), output: memoryReadingSchema },
} satisfies Record<string, PluginRpcMethodContract>;
