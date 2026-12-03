import { z } from "zod";
import { isRepoName } from "../github/names.js";

const name = z.string().trim().min(1).max(200);
const command = z
  .array(
    z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes("\0")),
  )
  .min(1)
  .max(64);
export const RELEASE_MODES = ["shadow", "live"] as const;
export const targetSchema = z.object({
  id: name,
  repo: name.toLowerCase().refine(isRepoName),
  macRepoPath: z.string().startsWith("/").max(4096),
  reviewModels: z
    .array(z.object({ providerId: name, model: name, reasoningLevel: name.optional() }))
    .min(1)
    .max(32),
  ownerPaths: z.array(z.string().min(1).max(1024)).max(256),
  mode: z.enum(RELEASE_MODES).default("shadow"),
  verify: command.optional(),
  deploy: command.optional(),
  deployed: command.optional(),
});
export type Target = z.infer<typeof targetSchema>;
const targets = z
  .array(targetSchema)
  .max(50)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.repo)).size === rows.length &&
      new Set(rows.map((r) => r.id)).size === rows.length,
  );
export function parseTargets(raw: string) {
  try {
    return targets.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}
export const verdictSchema = z
  .object({
    blockers: z
      .array(
        z
          .object({
            file: z.string().trim().min(1).max(500),
            line: z.number().int().positive(),
            scenario: z.string().trim().min(1).max(1200),
          })
          .strict(),
      )
      .max(10),
    ownerNeeded: z.boolean(),
    ownerReason: z.string().trim().max(800).optional(),
  })
  .strict();
export type Verdict = z.infer<typeof verdictSchema>;
export const replySchema = z
  .object({
    repo: name.toLowerCase().refine(isRepoName),
    pr: z.number().int().positive(),
    text: z.string().trim().min(1).max(4000),
  })
  .strict();
export const reviewMetadata = z.object({ review: z.object({ attemptId: z.uuid() }) });
export const ticketSchema = z.object({
  head: z.string().regex(/^[a-f0-9]{40}$/),
  attemptId: z.uuid(),
  text: replySchema.shape.text.optional(),
});
export const ticketKey = (repo: string, pr: number) => `release.${repo}#${pr}`;
