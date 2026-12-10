import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { runJobsPath, workflowRunsPath } from "./release/build-verdict.mjs";
import type { InstallRecord, LivePlugin } from "./release/install-record.mjs";

export { splitIncluded } from "./release/gh-response.mjs";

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

export const etagSchema = z.string().regex(/^(W\/)?"[^"\r\n]{1,200}"$/);
const ifNoneMatch = etagSchema.optional();

export const ghRequestSchema = z.discriminatedUnion("op", [
  z
    .object({
      op: z.literal("pull"),
      repo: repoName,
      number: z.number().int().positive(),
      ifNoneMatch,
    })
    .strict(),
  z
    .object({
      op: z.literal("recentPulls"),
      repo: repoName,
      page: z.number().int().min(1).max(RECENT_MAX_PAGES),
      ifNoneMatch,
    })
    .strict(),
  z.object({ op: z.literal("mainHead"), repo: repoName, ifNoneMatch }).strict(),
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
  z.object({ op: z.literal("compare"), repo: repoName, base: commitSha, head: commitSha }).strict(),
  z.object({ op: z.literal("commit"), repo: repoName, sha: commitSha }).strict(),
  z.object({ op: z.literal("commitPulls"), repo: repoName, sha: commitSha }).strict(),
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
    case "compare":
      return `/repos/${request.repo}/compare/${request.base}...${request.head}`;
    case "commit":
      return `/repos/${request.repo}/commits/${request.sha}`;
    case "commitPulls":
      return `/repos/${request.repo}/commits/${request.sha}/pulls`;
  }
}

// Large answers are cut to the fields the reader uses, on the host, before they travel.
const GH_FILTERS: Partial<Record<GhRequest["op"], string>> = {
  compare: "{status}",
  commit: "{sha, parents: [.parents[].sha]}",
  commitPulls: "[.[] | {number, merged_at, merge_commit_sha}]",
};

const GH_HEADERS = ["-H", "Accept: application/vnd.github+json"];

export function ghArgs(request: GhRequest): string[] {
  const filter = GH_FILTERS[request.op];
  const etag = "ifNoneMatch" in request ? request.ifNoneMatch : undefined;
  return [
    "api",
    "--include",
    "--method",
    "GET",
    ...GH_HEADERS,
    ...(etag === undefined ? [] : ["-H", `If-None-Match: ${etag}`]),
    ghPath(request),
    ...(filter === undefined ? [] : ["--jq", filter]),
  ];
}

export const GH_MERGE_TIMEOUT_MS = 30_000;
export const GH_MESSAGE_LIMIT = 400;

export const ghMergeInput = z
  .object({
    repo: repoName,
    number: z.number().int().positive(),
    head: commitSha,
    deadline: z.number().int().positive(),
  })
  .strict();
export type GhMergeInput = z.infer<typeof ghMergeInput>;

// What the server needs from GitHub's rate-limit headers; each field is absent when the header is.
export const ghRateSchema = z
  .object({
    remaining: z.number().int().min(0).optional(),
    reset: z.number().int().min(0).optional(),
    retryAfter: z.number().int().min(0).optional(),
    resource: z.string().max(40).optional(),
  })
  .strict();
export type GhRate = z.infer<typeof ghRateSchema>;

export const ghMergeOutput = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("answered"),
      httpStatus: z.number().int().min(100).max(599),
      message: z.string().max(GH_MESSAGE_LIMIT),
      rate: ghRateSchema.optional(),
    })
    .strict(),
  z.object({ status: z.literal("no_answer"), message: z.string().max(GH_MESSAGE_LIMIT) }).strict(),
  z.object({ status: z.literal("refused"), reason: z.enum(["deadline", "github_limit"]) }).strict(),
]);
export type GhMergeResult = z.infer<typeof ghMergeOutput>;

export function ghMergeArgs(input: GhMergeInput): string[] {
  return [
    "api",
    "--include",
    "--method",
    "PUT",
    ...GH_HEADERS,
    `/repos/${input.repo}/pulls/${input.number}/merge`,
    "-f",
    `sha=${input.head}`,
    "-f",
    "merge_method=merge",
  ];
}

export type GhResult =
  | {
      status: "ok";
      body: string;
      httpStatus?: number | undefined;
      etag?: string | undefined;
      rate?: GhRate | undefined;
    }
  | { status: "not_modified"; rate?: GhRate | undefined }
  | {
      status: "error";
      message: string;
      httpStatus?: number | undefined;
      rate?: GhRate | undefined;
    };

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

export const CHAIN_LENGTH = 10;
export const RECORD_LIMIT = 4 * 1024 * 1024;
export const PLUGIN_LIST_LIMIT = 4 * 1024 * 1024;

const scriptId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
const relativeScript = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !path.includes("\0") &&
      !path.startsWith("/") &&
      !path.startsWith("-") &&
      !path.split("/").includes(".."),
  );
const buildJob = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("\0"));
const deadline = z.number().int().positive();

export const releaseChainInput = z
  .object({ ...repoTarget, main: commitSha, installed: z.array(commitSha).min(1).max(64) })
  .strict();
export const releaseChainOutput = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("ok"),
      base: commitSha,
      chain: z.array(commitSha).max(CHAIN_LENGTH),
    })
    .strict(),
  z.object({ status: z.literal("off_main"), base: commitSha.nullable() }).strict(),
  z.object({ status: z.literal("unknown"), message: z.string().max(GH_MESSAGE_LIMIT) }).strict(),
]);
export const releaseContainsInput = z
  .object({
    repoPath: absolutePath,
    pairs: z
      .array(z.object({ descendant: commitSha, ancestor: commitSha }).strict())
      .min(1)
      .max(64),
  })
  .strict();
export const releaseContainsOutput = z.object({ contains: z.array(z.boolean()).max(64) }).strict();
export const releaseRangeInput = z
  .object({ repoPath: absolutePath, from: commitSha.nullable(), commit: commitSha })
  .strict();
export const releaseRangeOutput = z
  .object({ commits: z.array(commitSha).min(1).max(CHAIN_LENGTH) })
  .strict();

const recordSha = z.string().regex(/^[0-9a-f]{40}$/);
const recordText = z.string().min(1);
const attemptSchema = z
  .object({
    id: recordText,
    commit: recordSha,
    from: recordSha.nullable(),
    startedAt: recordText,
    endedAt: recordText.nullable(),
    phase: z.enum(["preparing", "installing", "ended"]),
    outcome: z.enum(["done", "failed", "not_restored", "not_run", "interrupted"]).nullable(),
    cause: recordText.nullable(),
    plugins: z.array(recordText),
    reason: z.string().nullable(),
    restoredTo: recordSha.nullable(),
  })
  .strict();
export const installRecordSchema = z
  .object({
    plugins: z.record(
      z.string(),
      z.object({ commit: recordSha.nullable(), rootDir: recordText.nullable() }).strict(),
    ),
    baseline: recordSha.nullable(),
    verified: z
      .object({
        commit: recordSha,
        plugins: z.record(z.string(), recordText),
        repository: z.array(recordText),
        at: recordText,
        attempt: recordText,
      })
      .strict()
      .nullable(),
    attempts: z.array(attemptSchema),
  })
  .strict() satisfies z.ZodType<InstallRecord>;
export const livePluginSchema = z
  .object({
    id: recordText,
    rootDir: recordText.nullable(),
    source: z.enum(["path", "builtin", "managed"]),
    state: z.enum(["running", "disabled", "needs-configuration", "other"]),
    reloadFailed: z.boolean(),
  })
  .strict() satisfies z.ZodType<LivePlugin>;

export const releaseInstalledInput = z
  .object({ installRecord: absolutePath, plugins: z.boolean() })
  .strict();
export const releaseInstalledOutput = z
  .object({
    record: installRecordSchema.nullable(),
    plugins: z.array(livePluginSchema).max(1024).nullable().optional(),
  })
  .strict();

export const releaseDeployStartInput = z
  .object({
    ...attemptRef,
    repoPath: absolutePath,
    commit: commitSha,
    deadline,
    deployScript: relativeScript,
    installRecord: absolutePath,
    workflow: workflowFile,
    buildJobs: z.array(buildJob).min(1).max(16),
    retryOf: scriptId.optional(),
  })
  .strict();
export const releaseDeployStartOutput = z.discriminatedUnion("status", [
  z.object({ status: z.literal("started"), command: releaseCommandState }).strict(),
  z
    .object({
      status: z.literal("refused"),
      reason: z.enum(["deadline", "tree"]),
      message: z.string().max(GH_MESSAGE_LIMIT),
    })
    .strict(),
]);

export type ReleaseChainInput = z.infer<typeof releaseChainInput>;
export type ReleaseChain = z.infer<typeof releaseChainOutput>;
export type ReleaseContainsInput = z.infer<typeof releaseContainsInput>;
export type ReleaseRangeInput = z.infer<typeof releaseRangeInput>;
export type ReleaseInstalledInput = z.infer<typeof releaseInstalledInput>;
export type ReleaseInstalled = z.infer<typeof releaseInstalledOutput>;
export type ReleaseDeployStartInput = z.infer<typeof releaseDeployStartInput>;
export type ReleaseDeployStart = z.infer<typeof releaseDeployStartOutput>;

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
      z
        .object({
          status: z.literal("ok"),
          body: z.string(),
          httpStatus,
          etag: etagSchema.optional(),
          rate: ghRateSchema.optional(),
        })
        .strict(),
      z.object({ status: z.literal("not_modified"), rate: ghRateSchema.optional() }).strict(),
      z
        .object({
          status: z.literal("error"),
          message: z.string(),
          httpStatus,
          rate: ghRateSchema.optional(),
        })
        .strict(),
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
  ghMerge: {
    input: ghMergeInput,
    output: ghMergeOutput,
  },
  releaseChain: {
    experimental_retryable: true,
    input: releaseChainInput,
    output: releaseChainOutput,
  },
  releaseContains: {
    experimental_retryable: true,
    input: releaseContainsInput,
    output: releaseContainsOutput,
  },
  releaseRange: {
    experimental_retryable: true,
    input: releaseRangeInput,
    output: releaseRangeOutput,
  },
  releaseInstalled: {
    experimental_retryable: true,
    input: releaseInstalledInput,
    output: releaseInstalledOutput,
  },
  releaseDeployStart: {
    input: releaseDeployStartInput,
    output: releaseDeployStartOutput,
  },
});
