import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const RELEASES_TAG = "releases";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const targetId = z.string().min(1).max(200);
const pr = z.number().int().positive();

export const REVIEW_STATES = ["none", "reviewing", "failed", "blockers", "accepted"] as const;

const queueRowSchema = z.object({
  pr,
  head: z.string(),
  review: z.enum(REVIEW_STATES),
  attention: z.string().nullable(),
  helperThreadId: z.string().nullable(),
  canRetry: z.boolean(),
  families: z
    .object({
      required: z.number(),
      passed: z.number(),
      configured: z.number(),
      limitedUntil: z.number().nullable(),
    })
    .nullable(),
});

const targetViewSchema = z.object({
  id: z.string(),
  repo: z.string(),
  mode: z.enum(["shadow", "live"]),
  landing: z.enum(["push", "github"]),
  problem: z.string().nullable(),
  held: z.boolean(),
  holdReason: z.string().nullable(),
  queue: z.array(queueRowSchema),
  run: z
    .object({
      attemptId: z.string(),
      step: z.string(),
      stepStartedAt: z.number(),
      prs: z.array(z.number()),
    })
    .nullable(),
  lastRun: z
    .object({
      attemptId: z.string(),
      outcome: z.string().nullable(),
      detail: z.string().nullable(),
      finishedAt: z.number(),
      canRetry: z.boolean(),
    })
    .nullable(),
  publishedSha: z.string().nullable(),
  waiting: z.string().nullable(),
  canRetryLanding: z.boolean(),
  lastPassAt: z.number().nullable(),
});
export type ReleaseTargetView = z.infer<typeof targetViewSchema>;

export const releaseActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["stop", "continue", "retry"]), targetId }).strict(),
  z.object({ action: z.literal("retry_run"), targetId, attemptId: z.string().max(64) }).strict(),
  z.object({ action: z.literal("retry_review"), targetId, pr, head: sha }).strict(),
]);
export type ReleaseAction = z.infer<typeof releaseActionSchema>;

export const ACTION_REFUSALS = [
  "not_control",
  "unknown_target",
  "not_current",
  "not_allowed",
  "main_moved",
  "failed",
  "not_this_incident",
  "held_by_person",
  "agent_retry_used",
] as const;
export type ActionRefusal = (typeof ACTION_REFUSALS)[number];

export const releasesRpcContract = {
  "releases.v1.view": {
    input: z.object({}).strict(),
    output: z.object({ control: z.boolean(), targets: z.array(targetViewSchema) }),
    tags: () => [RELEASES_TAG],
  },
  "releases.v1.act": {
    input: releaseActionSchema,
    output: z.object({
      ok: z.boolean(),
      refusal: z.enum(ACTION_REFUSALS).nullable(),
      reply: z.string().optional(),
    }),
  },
} satisfies Record<string, PluginRpcMethodContract>;
