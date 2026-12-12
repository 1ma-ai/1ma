import { z } from "zod";
import { isRepoName } from "../github/names.js";
import { familyOf } from "./families.js";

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
export const LANDINGS = ["push", "github"] as const;
export type Landing = (typeof LANDINGS)[number];
const PUSH_ONLY = ["verify", "deploy", "deployed"] as const;
const GITHUB_ONLY = ["workflow", "buildJobs", "installRecord", "deployScript"] as const;
const GITHUB_REQUIRED = ["workflow", "buildJobs", "installRecord"] as const;
const noNul = (value: string) => !value.includes("\0");
const jobName = z.string().trim().min(1).max(200).refine(noNul);
const targetObject = z
  .object({
    id: name,
    repo: name.toLowerCase().refine(isRepoName),
    repoPath: z.string().startsWith("/").max(4096),
    reviewModels: z
      .array(
        z
          .object({ providerId: name, model: name, reasoningLevel: name.optional() })
          .refine((m) => familyOf(m.providerId, m.model) !== "unknown", {
            message: "unknown model family",
          }),
      )
      .min(1)
      .max(32),
    mode: z.enum(RELEASE_MODES).default("shadow"),
    verify: command.optional(),
    deploy: command.optional(),
    deployed: command.optional(),
    landing: z.enum(LANDINGS).default("push"),
    workflow: z
      .string()
      .max(200)
      .regex(/^[\w.-]+\.ya?ml$/)
      .optional(),
    buildJobs: z
      .array(jobName)
      .min(1)
      .max(16)
      .refine((jobs) => new Set(jobs).size === jobs.length)
      .optional(),
    installRecord: z.string().startsWith("/").max(4096).refine(noNul).optional(),
    deployScript: z
      .string()
      .min(1)
      .max(1024)
      .refine((path) => noNul(path) && !path.startsWith("/") && !path.split("/").includes(".."))
      .optional(),
  })
  .superRefine((target, ctx) => {
    const issue = (field: string) =>
      ctx.addIssue({ code: "custom", path: [field], message: `not allowed for ${target.landing}` });
    if (target.landing === "github") {
      for (const field of PUSH_ONLY) if (target[field] !== undefined) issue(field);
      for (const field of GITHUB_REQUIRED) if (target[field] === undefined) issue(field);
      if (target.mode === "live" && target.deployScript === undefined) issue("deployScript");
    } else {
      for (const field of GITHUB_ONLY) if (target[field] !== undefined) issue(field);
    }
  });
export const targetFields = targetObject.shape;
// Targets stored before step 5 name the checkout `macRepoPath`; a target naming both is ambiguous.
export const targetSchema = z.preprocess((raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("macRepoPath" in raw))
    return raw;
  const { macRepoPath, ...rest } = raw as Record<string, unknown>;
  return "repoPath" in rest ? { ...rest, repoPath: null } : { ...rest, repoPath: macRepoPath };
}, targetObject);
export type Target = z.infer<typeof targetObject>;
const checkout = (path: string) => path.replace(/\/+$/, "");
const targets = z
  .array(targetSchema)
  .max(50)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.repo)).size === rows.length &&
      new Set(rows.map((r) => r.id)).size === rows.length,
  )
  .refine((rows) => {
    const github = rows.filter((row) => row.landing === "github");
    return !rows.some(
      (row) =>
        row.landing === "push" &&
        row.mode === "live" &&
        github.some(
          (other) => other.repo === row.repo || checkout(other.repoPath) === checkout(row.repoPath),
        ),
    );
  });
export type UsedLandings = ReadonlyMap<string, ReadonlySet<Landing>>;
export function landingChanged(target: Target, used: UsedLandings): boolean {
  const landings = used.get(target.id);
  return landings !== undefined && [...landings].some((landing) => landing !== target.landing);
}
// The repositories each target id has release history with.
export type UsedRepos = ReadonlyMap<string, ReadonlySet<string>>;
export function repoChanged(target: Pick<Target, "id" | "repo">, used: UsedRepos): boolean {
  const repos = used.get(target.id);
  return repos !== undefined && [...repos].some((repo) => repo !== target.repo);
}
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

// Who acts on a release target: a person in the panel, the superagent coworker's own task, or the
// incident task that answers one stop (`stopKey`). An agent acts only on the target of `repo`, the
// coworker's repository as read when the tool was called.
export type Actor =
  | { kind: "panel" }
  | { kind: "coworker"; thread: string; repo: string }
  | { kind: "incident"; thread: string; stopKey: string; repo: string };
export const actorName = (actor: Actor) =>
  actor.kind === "panel" ? "panel" : `${actor.kind}:${actor.thread}`;
