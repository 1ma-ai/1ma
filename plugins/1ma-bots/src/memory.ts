import { z } from "zod";
import { BotsError } from "./errors.js";
import { FACT_MAX, MEMORY_MAX } from "./limits.js";

export type MemoryChange =
  | { action: "append"; fact: string }
  | { action: "forget"; fact: string }
  | { action: "overwrite"; content: string; expectedSha256: string };

// One object with every field, not a union: Claude Code publishes a tool whose
// schema has no top-level type as a bare object, so the model would not see
// the fields. Which fields go with an action is checked by memoryChangeOf.
export const memoryChangeSchema = z.object({
  action: z
    .enum(["append", "forget", "overwrite"])
    .describe("append or forget one fact; overwrite replaces the whole memory"),
  fact: z.string().optional().describe("append and forget: the fact, one line"),
  content: z.string().optional().describe("overwrite: the whole new memory"),
  expectedSha256: z
    .string()
    .optional()
    .describe("overwrite: sha256 from the bot_read this memory was based on"),
});

export function memoryChangeOf(input: z.infer<typeof memoryChangeSchema>): MemoryChange {
  if (input.action === "overwrite") {
    if (input.content === undefined || input.expectedSha256 === undefined) {
      throw new BotsError("invalid", "overwrite needs content and expectedSha256 from bot_read");
    }
    return { action: "overwrite", content: input.content, expectedSha256: input.expectedSha256 };
  }
  if (input.fact === undefined) throw new BotsError("invalid", `${input.action} needs fact`);
  return input.action === "append"
    ? { action: "append", fact: input.fact }
    : { action: "forget", fact: input.fact };
}

function lines(memory: string): string[] {
  return memory.split("\n").filter((line) => line.trim() !== "");
}

function normalizeFact(fact: string): string {
  const trimmed = fact.trim().replace(/^[-*]\s+/, "");
  if (trimmed === "") throw new BotsError("invalid", "A fact must not be empty");
  if (trimmed.includes("\n")) throw new BotsError("invalid", "A fact is one line");
  if (trimmed.length > FACT_MAX) {
    throw new BotsError("invalid", `A fact is at most ${FACT_MAX} characters`);
  }
  return `- ${trimmed}`;
}

export function checkMemorySize(content: string): void {
  if (content.length > MEMORY_MAX) {
    throw new BotsError(
      "invalid",
      `Memory is limited to ${MEMORY_MAX} characters (this would be ${content.length}). Read it, condense it, then overwrite it.`,
    );
  }
}

export function appendFact(memory: string, fact: string): string {
  const line = normalizeFact(fact);
  const current = lines(memory);
  if (current.includes(line)) return memory;
  const next = [...current, line].join("\n");
  checkMemorySize(next);
  return next;
}

export function forgetFact(memory: string, fact: string): string {
  const current = lines(memory);
  const exact = fact.trim();
  let index = current.findIndex((item) => item.trim() === exact);
  if (index === -1) {
    const line = normalizeFact(fact);
    index = current.findIndex((item) => item.trim() === line);
  }
  if (index === -1) {
    throw new BotsError("not_found", "No such fact in memory; read memory for the exact line");
  }
  return current.toSpliced(index, 1).join("\n");
}
