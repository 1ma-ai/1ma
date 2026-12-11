import { type Claim, type ClaimingChat, checkClaim, readClaims } from "./claims.js";
import { describeError } from "./executors/paging.js";
import { repoFromRemoteUrl } from "./github/names.js";
import type { GitHubReader, PullRequest } from "./github/reader.js";
import { GitHubWaiting } from "./github/gate.js";
import type { Completeness, Executor, ServerId, ThreadMetadataRow } from "./observation.js";
import type { CheckoutClaimObservation, LinkDecision, PrStore } from "./pr-store.js";
import { type RepoPolicy, isWatchedRepo } from "./repos.js";
import type { SeenThread, Store } from "./store.js";

export const FIRST_LOOK_BACK_MS = 7 * 24 * 60 * 60 * 1000;
export const REREAD_CLOSED_MS = 24 * 60 * 60 * 1000;
const HINT_LIMIT = 5;

export interface PrPassDeps {
  readonly store: Store;
  readonly prStore: PrStore;
  readonly github: GitHubReader | null;
  readonly policy: RepoPolicy;
  readonly executors: ReadonlyMap<ServerId, Executor>;
  readonly localServer: ServerId;
  readonly remotelessProjects: ReadonlyMap<ServerId, ReadonlySet<string>>;
  readonly observed: ReadonlyMap<ServerId, Completeness>;
  readonly now: number;
  readonly signal: AbortSignal;
  readonly admitted: () => boolean;
}

interface Candidate {
  readonly chat: ClaimingChat;
  readonly claim: Claim;
}

// A chat whose claims the pass reads; `repo` is its project's repository. `known`: a chat no
// listing holds, read for the pull requests it was found holding before (keys `repo#number`); its
// project is unknown, so only those claims count, each checked as it was then.
interface ChatToRead {
  readonly serverId: ServerId;
  readonly threadId: string;
  readonly repo: string | null;
  readonly known?: ReadonlySet<string>;
}

type ClaimThread = SeenThread & ChatToRead;

function key(repo: string, number: number): string {
  return `${repo}#${number}`;
}

async function collectClaims(deps: PrPassDeps, threads: readonly ChatToRead[], problems: string[]) {
  const candidates = new Map<string, Candidate[]>();
  const read = new Set<string>();
  const remoteMetadata = new Map<ServerId, ThreadMetadataRow[]>();
  await Promise.all(
    [...deps.executors.values()].map(async (executor) => {
      if ((deps.observed.get(executor.serverId) ?? "failed") === "failed") return;
      const ids = threads
        .filter((thread) => thread.serverId === executor.serverId)
        .map((thread) => thread.threadId);
      if (ids.length === 0) return;
      let rows: readonly ThreadMetadataRow[];
      let unread: ReadonlySet<string>;
      try {
        const answer = await executor.readMetadata(ids, deps.signal);
        rows = answer.rows;
        unread = new Set(answer.unread);
      } catch (error) {
        problems.push(`${executor.serverId} claims: ${describeError(error)}`);
        return;
      }
      if (executor.serverId !== deps.localServer) remoteMetadata.set(executor.serverId, [...rows]);
      for (const id of ids) if (!unread.has(id)) read.add(`${executor.serverId}:${id}`);
      const byId = new Map(
        threads.map((thread) => [`${thread.serverId}:${thread.threadId}`, thread]),
      );
      for (const row of rows) {
        const thread = byId.get(`${executor.serverId}:${row.threadId}`);
        if (thread === undefined) continue;
        for (const claim of readClaims(row.metadata)) {
          if (thread.known !== undefined && !thread.known.has(key(claim.repo, claim.number)))
            continue;
          const list = candidates.get(key(claim.repo, claim.number)) ?? [];
          list.push({
            chat: {
              serverId: executor.serverId,
              threadId: row.threadId,
              projectRepo: thread.known === undefined ? thread.repo : claim.repo,
            },
            claim,
          });
          candidates.set(key(claim.repo, claim.number), list);
        }
      }
    }),
  );
  return { candidates, read, remoteMetadata };
}

export interface CurrentLink {
  readonly chat: string;
  readonly observed: boolean;
}

export interface ClaimChoice {
  readonly head: string;
  readonly claimants: readonly string[];
  readonly chosen: string;
}

const chatKey = (candidate: Candidate) => `${candidate.chat.serverId}:${candidate.chat.threadId}`;

function chatOf(key: string): { serverId: ServerId; threadId: string } {
  const at = key.indexOf(":");
  return { serverId: key.slice(0, at), threadId: key.slice(at + 1) };
}

// `unread`: claimants seen before whose chats this pass could not read. They count as claimants
// until read, so a chat that stays readable never wins by the other one's absence.
export function decideLink(
  policy: RepoPolicy,
  pull: PullRequest,
  candidates: readonly Candidate[],
  current: CurrentLink | null,
  unread: readonly string[] = [],
  choice: ClaimChoice | null = null,
): LinkDecision {
  const verdicts = candidates.map((candidate) => ({
    candidate,
    verdict: checkClaim(policy, candidate.chat, candidate.claim, pull),
  }));
  const valid = verdicts.filter((entry) => entry.verdict.ok);
  const chats = new Set(valid.map((entry) => chatKey(entry.candidate)));
  const claimants = new Set([...chats, ...unread]);
  // The owner's choice holds for the head and the claimants it was made for.
  if (
    choice !== null &&
    choice.head === pull.headSha &&
    [...claimants].every((chat) => choice.claimants.includes(chat))
  ) {
    if (chats.has(choice.chosen)) return { kind: "claim", ...chatOf(choice.chosen) };
    if (current?.chat === choice.chosen && !current.observed)
      return { kind: "kept", conflict: null };
  }
  if (current !== null && (!current.observed || chats.has(current.chat))) {
    const others = [...claimants].filter((chat) => chat !== current.chat).toSorted();
    if (others.length > 0) return { kind: "kept", conflict: others.join(",") };
    if (!current.observed) return { kind: "kept", conflict: null };
  }
  const only = valid[0];
  if (claimants.size === 1 && chats.size === 1 && only !== undefined) {
    return {
      kind: "claim",
      serverId: only.candidate.chat.serverId,
      threadId: only.candidate.chat.threadId,
    };
  }
  if (claimants.size > 1)
    return {
      kind: "none",
      problem: `claimed by ${claimants.size} chats`,
      claimants: [...claimants].toSorted().join(","),
    };
  const rejected = verdicts.find((entry) => !entry.verdict.ok);
  return {
    kind: "none",
    problem: rejected !== undefined && !rejected.verdict.ok ? rejected.verdict.problem : null,
    claimants: null,
  };
}

function branchHint(threads: readonly ClaimThread[], pull: PullRequest): string | null {
  const matches = threads
    .filter((thread) => thread.repo === pull.repo && thread.branch === pull.headRef)
    .map((thread) => `${thread.serverId}:${thread.threadId}`);
  if (matches.length === 0) return null;
  return matches.slice(0, HINT_LIMIT).join(",");
}

interface RepoBatch {
  readonly repo: string;
  readonly pulls: readonly PullRequest[];
  readonly cursor: number | null;
}

async function recentOfRepo(
  deps: PrPassDeps,
  github: GitHubReader,
  repo: string,
  problems: string[],
): Promise<{ found: Map<number, PullRequest>; cursor: number | null }> {
  const found = new Map<number, PullRequest>();
  const since = deps.prStore.cursor(repo) ?? deps.now - FIRST_LOOK_BACK_MS;
  let cursor: number | null = null;
  try {
    const recent = await github.recentPulls(repo, since, deps.signal);
    for (const pull of recent.pulls) found.set(pull.number, pull);
    if (recent.complete) cursor = Math.max(since, ...recent.pulls.map((pull) => pull.updatedAt));
  } catch (error) {
    problems.push(`${repo} recent pull requests: ${describeError(error)}`);
  }
  return { found, cursor };
}

// Lists of every repository first, then the single reads, oldest observation first across all
// repositories: when the GitHub share runs out, the next pass starts where this one stopped.
async function pullsOfRepos(
  deps: PrPassDeps,
  github: GitHubReader,
  claimedOf: (repo: string) => readonly number[],
  problems: string[],
): Promise<RepoBatch[]> {
  const repos = [...deps.policy.connected.keys()];
  const lists = await Promise.all(repos.map((repo) => recentOfRepo(deps, github, repo, problems)));
  const rereads = repos.flatMap((repo, index) =>
    [...new Set([...claimedOf(repo), ...deps.prStore.toReread(repo, REREAD_CLOSED_MS, deps.now)])]
      .filter((number) => !lists[index]!.found.has(number))
      .map((number) => ({
        index,
        repo,
        number,
        seenAt: deps.prStore.lastLook(repo, number),
      })),
  );
  await Promise.all(
    rereads
      .toSorted((a, b) => a.seenAt - b.seenAt)
      .map(async ({ index, repo, number }) => {
        try {
          lists[index]!.found.set(number, await github.pull(repo, number, deps.signal));
        } catch (error) {
          if (!(error instanceof GitHubWaiting)) deps.prStore.rereadFailed(repo, number, deps.now);
          problems.push(`${repo}#${number}: ${describeError(error)}`);
        }
      }),
  );
  return repos.map((repo, index) => ({
    repo,
    pulls: [...lists[index]!.found.values()],
    cursor: lists[index]!.cursor,
  }));
}

function recordLink(
  deps: PrPassDeps,
  pull: PullRequest,
  candidates: readonly Candidate[],
  read: ReadonlySet<string>,
  threads: readonly ClaimThread[],
): void {
  const current = deps.prStore.get(pull.repo, pull.number);
  const linked =
    current?.linkKind === "claim" &&
    current.deliveryServerId !== null &&
    current.deliveryThreadId !== null
      ? `${current.deliveryServerId}:${current.deliveryThreadId}`
      : null;
  const choice = deps.prStore.choice(pull.repo, pull.number);
  const valid = new Set(
    candidates
      .filter((candidate) => checkClaim(deps.policy, candidate.chat, candidate.claim, pull).ok)
      .map(chatKey),
  );
  // A chat last read holding a valid claim stays a claimant until a read shows it without one.
  const known = new Set(deps.prStore.claimants(pull.repo, pull.number));
  const unread = [...known].filter((chat) => !read.has(chat) && chat !== linked);
  const decision = decideLink(
    deps.policy,
    pull,
    candidates,
    linked === null ? null : { chat: linked, observed: read.has(linked) },
    unread,
    choice,
  );
  deps.prStore.record(pull, decision, branchHint(threads, pull), deps.now);
  deps.prStore.observeClaimants(
    pull.repo,
    pull.number,
    [...valid],
    [...known, ...candidates.map(chatKey)].filter((chat) => read.has(chat) && !valid.has(chat)),
  );
  // The choice was made for one head, one set of claimants and a chat that claimed it; a new head,
  // a new claimant or a read withdrawal ends it, so nothing returning brings it back.
  if (
    choice !== null &&
    (choice.head !== pull.headSha ||
      [...valid, ...unread].some((chat) => !choice.claimants.includes(chat)) ||
      (read.has(choice.chosen) && !valid.has(choice.chosen)))
  )
    deps.prStore.forgetChoice(pull.repo, pull.number);
}

function modelReadOf(
  deps: PrPassDeps,
  pull: PullRequest,
  threads: readonly ClaimThread[],
  problems: string[],
): (() => Promise<void>) | null {
  const link = deps.prStore.get(pull.repo, pull.number);
  if (link?.linkKind !== "claim" || pull.state !== "open" || link.deliveryServerId === null)
    return null;
  const serverId = link.deliveryServerId;
  const threadId = link.deliveryThreadId;
  const executor = deps.executors.get(serverId);
  const thread = threads.find(
    (candidate) => candidate.serverId === serverId && candidate.threadId === threadId,
  );
  const claimant =
    threadId === null ? null : { serverId, threadId, providerId: thread?.providerId ?? null };
  if (
    executor === undefined ||
    claimant === null ||
    thread === undefined ||
    deps.observed.get(serverId) === "failed"
  ) {
    deps.prStore.markChatModelGap(pull.repo, pull.number, claimant);
    return null;
  }
  const read = { ...claimant, providerId: thread.providerId };
  return () =>
    executor.threadModel(read.threadId, deps.signal).then(
      (model) => {
        if (!deps.admitted()) return;
        if (model === null) deps.prStore.markChatModelGap(pull.repo, pull.number, read);
        else deps.prStore.observeChatModel(pull.repo, pull.number, read, model, deps.now);
      },
      (error: unknown) => {
        if (!deps.admitted()) return;
        deps.prStore.markChatModelGap(pull.repo, pull.number, read);
        problems.push(`${serverId}:${threadId} model: ${describeError(error)}`);
      },
    );
}

export async function runPrPass(
  deps: PrPassDeps,
): Promise<{ problems: string[]; remoteMetadata: ReadonlyMap<ServerId, ThreadMetadataRow[]> }> {
  const problems: string[] = [];
  const { github } = deps;
  if (github === null || deps.policy.connected.size === 0)
    return { problems, remoteMetadata: new Map() };
  const threads: ClaimThread[] = [];
  const listedChats = new Set<string>();
  for (const [serverId, executor] of deps.executors) {
    const seen = deps.store.threadsSeen(serverId);
    const listed = new Set(seen.map((thread) => thread.threadId));
    // A relayed server also reports claims of threads no snapshot lists.
    const reported = (executor.claimingThreads?.() ?? [])
      .filter((thread) => !listed.has(thread.threadId))
      .map((thread) => ({ ...thread, branch: null }));
    for (const thread of [...seen, ...reported]) {
      listedChats.add(`${serverId}:${thread.threadId}`);
      const repo = repoFromRemoteUrl(thread.remoteUrl);
      if (
        isWatchedRepo(deps.policy, repo) ||
        (thread.remoteUrl === null && deps.remotelessProjects.get(serverId)?.has(thread.projectId))
      )
        threads.push({ ...thread, serverId, repo });
    }
  }
  // Every claimant and linked chat no listing holds is read again, so that its withdrawal or its
  // deletion ends its claims whatever server holds it. A listed chat is read only as listed.
  const known = new Map<string, ChatToRead & { known: Set<string> }>();
  const watched = new Set<string>();
  for (const chat of deps.prStore.knownChats()) {
    const id = `${chat.serverId}:${chat.threadId}`;
    if (!deps.executors.has(chat.serverId) || listedChats.has(id)) continue;
    const entry = known.get(id) ?? {
      serverId: chat.serverId,
      threadId: chat.threadId,
      repo: null,
      known: new Set<string>(),
    };
    entry.known.add(key(chat.repo, chat.number));
    known.set(id, entry);
    if (isWatchedRepo(deps.policy, chat.repo)) watched.add(id);
  }
  const { candidates, read, remoteMetadata } = await collectClaims(
    deps,
    [...threads, ...[...known.entries()].filter(([id]) => watched.has(id)).map(([, chat]) => chat)],
    problems,
  );
  const batches = await pullsOfRepos(
    deps,
    github,
    (repo) =>
      [...candidates.values()]
        .flat()
        .filter((candidate) => candidate.claim.repo === repo)
        .map((candidate) => candidate.claim.number),
    problems,
  );
  if (!deps.admitted()) return { problems, remoteMetadata: new Map() };
  const checkoutClaims: CheckoutClaimObservation[] = [];
  const modelReads = deps.prStore.batch(() => {
    for (const batch of batches)
      if (batch.cursor !== null) deps.prStore.setCursor(batch.repo, batch.cursor);
    deps.prStore.withdrawUnclaimed(
      read,
      new Set(
        [...candidates.values()]
          .flat()
          .map(
            (candidate) =>
              `${key(candidate.claim.repo, candidate.claim.number)}@${chatKey(candidate)}`,
          ),
      ),
    );
    return batches.flatMap((batch) =>
      batch.pulls.flatMap((pull) => {
        const claims = candidates.get(key(pull.repo, pull.number)) ?? [];
        recordLink(deps, pull, claims, read, threads);
        if (pull.state === "open") {
          const folderClaims = claims.filter(
            ({ chat, claim }) => chat.projectRepo === null && claim.checkoutConfirmed,
          );
          if (folderClaims.length > 0) checkoutClaims.push({ pull, candidates: folderClaims });
        }
        return modelReadOf(deps, pull, threads, problems) ?? [];
      }),
    );
  });
  deps.prStore.observeCheckoutClaims(checkoutClaims, deps.now);
  await Promise.all(modelReads.map((start) => start()));
  return { problems, remoteMetadata };
}
