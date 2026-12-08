import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { runJobsPath, workflowRunsPath } from "./release/build-verdict.mjs";

export const GH_OUTPUT_LIMIT = 4 * 1024 * 1024;
export const JOURNAL_TAIL_BYTES = 2 * 1024 * 1024;
export const RECENT_PAGE_SIZE = 50;
export const RECENT_MAX_PAGES = 3;

const repoPart = z
  .string()
  .regex(/^[A-Za-z0-9_.-]+$/)
  .refine((part) => part !== "." && part !== "..");
const repoName = z.string().refine((value) => {
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) => repoPart.safeParse(part).success);
});

export const workflowFile = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.ya?ml$/);
const commitSha = z.string().regex(/^[0-9a-f]{40}$/);

export const ghRequestSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("pull"), repo: repoName, number: z.number().int().positive() }).strict(),
  z
    .object({
      op: z.literal("recentPulls"),
      repo: repoName,
      page: z.number().int().min(1).max(RECENT_MAX_PAGES),
    })
    .strict(),
  z.object({ op: z.literal("mainHead"), repo: repoName }).strict(),
  z
    .object({
      op: z.literal("workflowRuns"),
      repo: repoName,
      workflow: workflowFile,
      sha: commitSha,
    })
    .strict(),
  z
    .object({ op: z.literal("runJobs"), repo: repoName, runId: z.number().int().positive() })
    .strict(),
]);

export type GhRequest = z.infer<typeof ghRequestSchema>;

export function ghPath(request: GhRequest): string {
  switch (request.op) {
    case "pull":
      return `/repos/${request.repo}/pulls/${request.number}`;
    case "recentPulls":
      return `/repos/${request.repo}/pulls?state=all&sort=updated&direction=desc&per_page=${RECENT_PAGE_SIZE}&page=${request.page}`;
    case "mainHead":
      return `/repos/${request.repo}/commits?sha=main&per_page=1`;
    case "workflowRuns":
      return workflowRunsPath(request.repo, request.workflow, request.sha);
    case "runJobs":
      return runJobsPath(request.repo, request.runId);
  }
}

export function ghArgs(request: GhRequest): string[] {
  return [
    "api",
    "--include",
    "--method",
    "GET",
    "-H",
    "Accept: application/vnd.github+json",
    ghPath(request),
  ];
}

export type GhResult =
  | { status: "ok"; body: string; httpStatus?: number | undefined }
  | { status: "error"; message: string; httpStatus?: number | undefined };

// `gh api --include` prints the status line and headers before the body, on
// success and on an HTTP error alike. Only the final response counts when an
// interim one (1xx) comes first.
export function splitIncluded(stdout: string): { httpStatus: number; body: string } | null {
  let rest = stdout;
  for (;;) {
    const status = /^HTTP\/[0-9.]+ ([0-9]{3})[^\n]*\n/.exec(rest);
    if (status === null) return null;
    const end = /\r?\n\r?\n/.exec(rest);
    const httpStatus = Number(status[1]);
    if (end === null) return httpStatus >= 200 ? { httpStatus, body: "" } : null;
    rest = rest.slice(end.index + end[0].length);
    if (httpStatus >= 200) return { httpStatus, body: rest };
  }
}

export const journalTailSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ok"), text: z.string(), truncated: z.boolean() }).strict(),
  z.object({ status: z.literal("unconfigured") }).strict(),
  z.object({ status: z.literal("error"), message: z.string() }).strict(),
]);

export type JournalTail = z.infer<typeof journalTailSchema>;

const pathField = z.string().min(1).max(4096);
const checkoutSchema = z
  .object({ origin: z.string().max(8192), branch: z.string().nullable() })
  .strict();
export type Checkout = z.infer<typeof checkoutSchema>;

export const RELEASE_LOG_TAIL_BYTES = 8 * 1024;
export const RELEASE_STEPS = ["verify", "deploy", "deployed"] as const;
export type ReleaseCommandStep = (typeof RELEASE_STEPS)[number];

const releaseId = z.string().regex(/^[a-z0-9-]{1,64}$/);
const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
const absolutePath = pathField.refine((value) => value.startsWith("/") && !value.includes("\0"));
const remoteName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const branchName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/)
  .refine(
    (value) =>
      !value.includes("..") &&
      !value.includes("//") &&
      !value.endsWith("/") &&
      !value.endsWith(".lock"),
  );
const prNumber = z.number().int().positive();
const releaseHead = z.object({ pr: prNumber, sha }).strict();
const argv = z
  .array(
    z
      .string()
      .min(1)
      .max(4096)
      .refine((value) => !value.includes("\0")),
  )
  .min(1)
  .max(64);
const envRecord = z
  .record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/), z.string().max(8192))
  .refine((value) => Object.keys(value).length <= 64);
const repoTarget = { repoPath: absolutePath, remote: remoteName };
const attemptRef = { targetId: releaseId, attemptId: releaseId };
const commandRef = {
  ...attemptRef,
  step: z.enum(RELEASE_STEPS),
  run: z.number().int().min(0).max(9).default(0),
};

export const releasePrepareInput = z
  .object({
    ...attemptRef,
    ...repoTarget,
    baseSha: sha,
    heads: z.array(releaseHead).min(1).max(50),
  })
  .strict();
export const releasePrepareOutput = z
  .object({
    merged: z.array(prNumber),
    conflicts: z.array(prNumber),
    candidateSha: sha,
    worktree: absolutePath,
  })
  .strict();
export const releaseStartCommandInput = z
  .object({
    ...commandRef,
    cwd: absolutePath,
    argv,
    env: envRecord,
    timeoutMs: z
      .number()
      .int()
      .min(1)
      .max(4 * 60 * 60 * 1000),
  })
  .strict();
export const releaseCommandStatusInput = z.object(commandRef).strict();
export const releaseCommandState = z.discriminatedUnion("status", [
  z.object({ status: z.literal("running"), tail: z.string() }).strict(),
  z
    .object({
      status: z.literal("finished"),
      exitCode: z.number().int().nullable(),
      signal: z.string().nullable(),
      tail: z.string(),
    })
    .strict(),
  z.object({ status: z.literal("lost"), tail: z.string() }).strict(),
  z.object({ status: z.literal("absent"), tail: z.string() }).strict(),
]);
export const releaseReadRemoteInput = z.object({ ...repoTarget, branch: branchName }).strict();
export const releaseReadRemoteOutput = z.object({ sha: sha.nullable() }).strict();
export const releasePushInput = z
  .object({ ...repoTarget, branch: branchName, expectedOldSha: sha, newSha: sha })
  .strict();
export const releasePushOutput = z
  .object({ status: z.enum(["pushed", "rejected", "error"]), message: z.string() })
  .strict();
export const releaseRevertInput = z
  .object({ ...attemptRef, ...repoTarget, currentSha: sha, publishedSha: sha })
  .strict();
export const releaseRevertOutput = z.object({ revertSha: sha }).strict();
export const releaseCleanupInput = z.object({ ...attemptRef, repoPath: absolutePath }).strict();

export type ReleasePrepareInput = z.infer<typeof releasePrepareInput>;
export type ReleasePrepareOutput = z.infer<typeof releasePrepareOutput>;
export type ReleaseStartCommandInput = z.input<typeof releaseStartCommandInput>;
export type ReleaseCommandStatusInput = z.input<typeof releaseCommandStatusInput>;
export type ReleaseCommandState = z.infer<typeof releaseCommandState>;
export type ReleaseReadRemoteInput = z.infer<typeof releaseReadRemoteInput>;
export type ReleasePushInput = z.infer<typeof releasePushInput>;
export type ReleasePushOutput = z.infer<typeof releasePushOutput>;
export type ReleaseRevertInput = z.infer<typeof releaseRevertInput>;
export type ReleaseCleanupInput = z.infer<typeof releaseCleanupInput>;

const httpStatus = z.number().int().min(100).max(599).optional();

export const hostContract = defineRpcContract({
  inspectCheckout: {
    experimental_retryable: true,
    input: z.object({ environmentPath: pathField, checkout: pathField }).strict(),
    output: checkoutSchema.nullable(),
  },
  checkoutOrigins: {
    experimental_retryable: true,
    input: z.object({ environmentPath: pathField }).strict(),
    output: z.array(z.string().max(8192)).max(129),
  },
  readJournal: {
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: journalTailSchema,
  },
  gh: {
    experimental_retryable: true,
    input: ghRequestSchema,
    output: z.discriminatedUnion("status", [
      z.object({ status: z.literal("ok"), body: z.string(), httpStatus }).strict(),
      z.object({ status: z.literal("error"), message: z.string(), httpStatus }).strict(),
    ]),
  },
  releasePrepare: {
    experimental_retryable: true,
    input: releasePrepareInput,
    output: releasePrepareOutput,
  },
  releaseStartCommand: {
    experimental_retryable: true,
    input: releaseStartCommandInput,
    output: releaseCommandState,
  },
  releaseCommandStatus: {
    experimental_retryable: true,
    input: releaseCommandStatusInput,
    output: releaseCommandState,
  },
  releaseReadRemote: {
    experimental_retryable: true,
    input: releaseReadRemoteInput,
    output: releaseReadRemoteOutput,
  },
  releasePush: {
    input: releasePushInput,
    output: releasePushOutput,
  },
  releaseRevertCommit: {
    experimental_retryable: true,
    input: releaseRevertInput,
    output: releaseRevertOutput,
  },
  releaseCleanup: {
    experimental_retryable: true,
    input: releaseCleanupInput,
    output: z.object({}).strict(),
  },
});
