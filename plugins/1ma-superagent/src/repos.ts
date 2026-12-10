import { z } from "zod";
import { isRepoName } from "./github/names.js";
import type { ServerId } from "./observation.js";
import { serverNameSchema } from "./server-name.js";

const repoName = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .refine(isRepoName, "use owner/name");

const accounts = z.array(z.string().min(1).max(100)).max(20);

export const reposSettingSchema = z
  .array(
    z
      .object({
        repo: repoName,
        accounts: z.record(serverNameSchema, accounts).optional(),
      })
      .strict(),
  )
  .max(50);

export interface ConnectedRepo {
  readonly repo: string;
  // Keyed by server name; a server without an entry pushes as nobody.
  readonly accounts: Readonly<Partial<Record<ServerId, readonly string[]>>>;
}

export interface RepoPolicy {
  readonly connected: ReadonlyMap<string, ConnectedRepo>;
  readonly excluded: ReadonlySet<string>;
}

export function parseReposSetting(raw: string): ConnectedRepo[] | string {
  let json: unknown;
  try {
    json = JSON.parse(raw === "" ? "[]" : raw);
  } catch {
    return "not valid JSON";
  }
  const parsed = reposSettingSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return `${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`;
  }
  return parsed.data.map((entry) => ({
    repo: entry.repo,
    accounts: Object.fromEntries(
      Object.entries(entry.accounts ?? {}).map(([server, logins]) => [
        server,
        logins.map((login) => login.toLowerCase()),
      ]),
    ),
  }));
}

export function parseExcludedSetting(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((value) => value.trim().toLowerCase())
    .filter((value) => value !== "");
}

export function repoPolicy(
  connected: readonly ConnectedRepo[],
  excluded: readonly string[],
): RepoPolicy {
  const excludedSet = new Set(excluded);
  return {
    connected: new Map(
      connected.filter((entry) => !excludedSet.has(entry.repo)).map((entry) => [entry.repo, entry]),
    ),
    excluded: excludedSet,
  };
}

export function isExcludedRepo(policy: Pick<RepoPolicy, "excluded">, repo: string | null): boolean {
  return repo !== null && policy.excluded.has(repo);
}

export function isWatchedRepo(policy: RepoPolicy, repo: string | null): repo is string {
  return repo !== null && !isExcludedRepo(policy, repo) && policy.connected.has(repo);
}
