import { z } from "zod";
import { describeError } from "../executors/paging.js";
import { type BuildVerdict, readBuildVerdict } from "../release/build-verdict.mjs";
import {
  type GhRequest,
  type GhResult,
  RECENT_MAX_PAGES,
  RECENT_PAGE_SIZE,
  ghPath,
} from "../host-contract.js";

export { RECENT_MAX_PAGES, RECENT_PAGE_SIZE };

export type GhApi = (request: GhRequest, signal: AbortSignal) => Promise<GhResult>;

const pullSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  draft: z.boolean().default(true),
  merged_at: z.string().nullable().optional(),
  created_at: z.string(),
  updated_at: z.string(),
  user: z.object({ login: z.string() }).nullable(),
  head: z.object({
    ref: z.string(),
    sha: z.string(),
    repo: z.object({ full_name: z.string() }).nullable(),
  }),
  base: z.object({ ref: z.string().default(""), repo: z.object({ full_name: z.string() }) }),
});

export interface PullRequest {
  readonly draft: boolean;
  readonly baseRef: string;
  readonly repo: string;
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly author: string | null;
  readonly headRepo: string | null;
  readonly headRef: string;
  readonly headSha: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const shaSchema = z.string().regex(/^[0-9a-f]{40}$/);

const pullDetailSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(["open", "closed"]),
  merged: z.boolean(),
  draft: z.boolean(),
  mergeable_state: z.string(),
  merge_commit_sha: shaSchema.nullable(),
  head: z.object({ sha: shaSchema }),
  base: z.object({ ref: z.string() }),
});

export interface PullDetail {
  readonly number: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly draft: boolean;
  readonly baseRef: string;
  readonly headSha: string;
  readonly mergeableState: string;
  readonly mergeCommitSha: string | null;
}

export type CompareStatus = "ahead" | "behind" | "identical" | "diverged";

const compareSchema = z
  .object({ status: z.enum(["ahead", "behind", "identical", "diverged"]) })
  .strict();
const commitSchema = z.object({ sha: shaSchema, parents: z.array(shaSchema) }).strict();
const commitPullsSchema = z.array(
  z
    .object({
      number: z.number().int().positive(),
      merged_at: z.string().nullable(),
      merge_commit_sha: shaSchema.nullable(),
    })
    .strict(),
);

export class GitHubError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubError";
  }
}

// A request the GitHub gate did not send because of a limit; callers report the wait as such.
export type WaitReason = "primary" | "secondary" | "reserve" | "budget";

function clock(at: number): string {
  return `${new Date(at).toISOString().slice(11, 16)} UTC`;
}

export class GitHubWaiting extends GitHubError {
  readonly until: number;
  readonly reason: WaitReason;
  constructor(until: number, reason: WaitReason) {
    super(
      reason === "budget"
        ? `GitHub request share of this plugin is used up until ${clock(until)}`
        : `GitHub limit: waiting until ${clock(until)} (${reason})`,
    );
    this.name = "GitHubWaiting";
    this.until = until;
    this.reason = reason;
  }
}

function toPullRequest(raw: z.infer<typeof pullSchema>): PullRequest {
  return {
    draft: raw.draft,
    baseRef: raw.base.ref,
    repo: raw.base.repo.full_name.toLowerCase(),
    number: raw.number,
    state: raw.merged_at ? "merged" : raw.state,
    author: raw.user?.login.toLowerCase() ?? null,
    headRepo: raw.head.repo?.full_name.toLowerCase() ?? null,
    headRef: raw.head.ref,
    headSha: raw.head.sha,
    createdAt: Date.parse(raw.created_at),
    updatedAt: Date.parse(raw.updated_at),
  };
}

export interface GitHubReader {
  pull(repo: string, number: number, signal: AbortSignal): Promise<PullRequest>;
  recentPulls(
    repo: string,
    since: number,
    signal: AbortSignal,
  ): Promise<{ pulls: PullRequest[]; complete: boolean }>;
  mainHead(repo: string, signal: AbortSignal): Promise<string>;
  buildVerdict(
    build: { repo: string; workflow: string; sha: string; buildJobs: readonly string[] },
    signal: AbortSignal,
  ): Promise<BuildVerdict>;
}

export interface LandingReads {
  pullDetail(repo: string, number: number, signal: AbortSignal): Promise<PullDetail>;
  compareStatus(
    repo: string,
    base: string,
    head: string,
    signal: AbortSignal,
  ): Promise<CompareStatus>;
  commitParents(repo: string, sha: string, signal: AbortSignal): Promise<string[]>;
  mergedPullsOf(repo: string, sha: string, signal: AbortSignal): Promise<number[]>;
}

export function createGitHubReader(gh: GhApi): GitHubReader & LandingReads {
  async function getJson<T>(
    request: GhRequest,
    schema: z.ZodType<T>,
    signal: AbortSignal,
  ): Promise<T> {
    const path = ghPath(request);
    const result = await gh(request, signal);
    if (result.status === "not_modified")
      throw new GitHubError(`gh api ${path}: 304 without a cached answer`);
    if (result.status === "error") throw new GitHubError(`gh api ${path}: ${result.message}`);
    let json: unknown;
    try {
      json = JSON.parse(result.body);
    } catch {
      throw new GitHubError(`gh api ${path}: not JSON`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new GitHubError(`gh api ${path}: unexpected shape at ${issue?.path.join(".") ?? "?"}`);
    }
    return parsed.data;
  }

  return {
    async pull(repo, number, signal) {
      return toPullRequest(await getJson({ op: "pull", repo, number }, pullSchema, signal));
    },
    async mainHead(repo, signal) {
      const [head] = await getJson(
        { op: "mainHead", repo },
        z.array(z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) })),
        signal,
      );
      if (head === undefined) throw new GitHubError(`${repo} has no commits on main`);
      return head.sha;
    },
    async pullDetail(repo, number, signal) {
      const raw = await getJson({ op: "pull", repo, number }, pullDetailSchema, signal);
      return {
        number: raw.number,
        state: raw.state,
        merged: raw.merged,
        draft: raw.draft,
        baseRef: raw.base.ref,
        headSha: raw.head.sha,
        mergeableState: raw.mergeable_state,
        mergeCommitSha: raw.merge_commit_sha,
      };
    },
    async compareStatus(repo, base, head, signal) {
      return (await getJson({ op: "compare", repo, base, head }, compareSchema, signal)).status;
    },
    async commitParents(repo, sha, signal) {
      const commit = await getJson({ op: "commit", repo, sha }, commitSchema, signal);
      if (commit.sha !== sha) throw new GitHubError(`gh api commit ${sha}: answered ${commit.sha}`);
      return commit.parents;
    },
    async mergedPullsOf(repo, sha, signal) {
      const pulls = await getJson({ op: "commitPulls", repo, sha }, commitPullsSchema, signal);
      return pulls
        .filter((pull) => pull.merged_at !== null && pull.merge_commit_sha === sha)
        .map((pull) => pull.number);
    },
    async recentPulls(repo, since, signal) {
      const collect = async (
        page: number,
        found: PullRequest[],
      ): Promise<{ pulls: PullRequest[]; complete: boolean }> => {
        if (page > RECENT_MAX_PAGES) return { pulls: found, complete: false };
        const rows = await getJson({ op: "recentPulls", repo, page }, z.array(pullSchema), signal);
        const pulls = rows.map(toPullRequest);
        const fresh = pulls.filter((pull) => pull.updatedAt >= since);
        const all = [...found, ...fresh];
        if (fresh.length < pulls.length || rows.length < RECENT_PAGE_SIZE)
          return { pulls: all, complete: true };
        return collect(page + 1, all);
      };
      return collect(1, []);
    },
    async buildVerdict(build, signal) {
      try {
        return await readBuildVerdict(async (request) => {
          const result = await gh(request, signal);
          if (result.status === "ok") return result;
          if (result.status === "not_modified")
            return { status: "error", message: "304 without a cached answer" };
          if (result.httpStatus === 404) return { status: "missing" };
          return result;
        }, build);
      } catch (error) {
        if (error instanceof GitHubWaiting) throw error;
        throw new GitHubError(`build of ${build.sha}: ${describeError(error)}`);
      }
    },
  };
}
