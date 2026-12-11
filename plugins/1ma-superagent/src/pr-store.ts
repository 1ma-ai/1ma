import type Database from "better-sqlite3";
import { type Claim, type ClaimingChat, checkClaim } from "./claims.js";
import type { PullRequest } from "./github/reader.js";
import type { ServerId } from "./observation.js";
import type { ClaimChoice } from "./pr-pass.js";
import { type RepoPolicy, isExcludedRepo, repoPolicy } from "./repos.js";
import { isServerName } from "./server-name.js";

// Older failures no longer change the order: every reread they pushed back has had its turn.
const REREAD_FAILURE_KEPT_MS = 7 * 24 * 60 * 60_000;

export interface PrLinkRow {
  repo: string;
  number: number;
  headRepo: string | null;
  headRef: string;
  headSha: string;
  author: string | null;
  prState: "open" | "closed" | "merged";
  prUpdatedAt: number;
  deliveryServerId: ServerId | null;
  deliveryThreadId: string | null;
  linkKind: "claim" | "manual" | null;
  linkConfirmedAt: number | null;
  conflictChat: string | null;
  conflictSince: number | null;
  claimProblem: string | null;
  branchHint: string | null;
  provenanceGap: boolean;
  unlinkedSince: number | null;
  observedAt: number;
}

interface RawLink {
  repo: string;
  number: number;
  head_repo: string | null;
  head_ref: string;
  head_sha: string;
  author: string | null;
  pr_state: string;
  pr_updated_at: number;
  delivery_server_id: string | null;
  delivery_thread_id: string | null;
  link_kind: string | null;
  link_confirmed_at: number | null;
  conflict_chat: string | null;
  conflict_since: number | null;
  claim_problem: string | null;
  branch_hint: string | null;
  provenance_gap: number;
  unlinked_since: number | null;
  observed_at: number;
}

// A task that claimed a PR; its provider is null when no snapshot lists it.
export interface Claimant {
  readonly serverId: ServerId;
  readonly threadId: string;
  readonly providerId: string | null;
}

export interface ChatModelRow {
  providerId: string;
  model: string;
  firstSeenAt: number;
  lastSeenAt: number;
}

function chatParts(chat: string): { serverId: string; threadId: string } {
  const at = chat.indexOf(":");
  return { serverId: chat.slice(0, at), threadId: chat.slice(at + 1) };
}

function toLink(raw: RawLink): PrLinkRow {
  const state = raw.pr_state === "merged" || raw.pr_state === "closed" ? raw.pr_state : "open";
  const server = isServerName(raw.delivery_server_id) ? raw.delivery_server_id : null;
  const kind = raw.link_kind === "claim" || raw.link_kind === "manual" ? raw.link_kind : null;
  return {
    repo: raw.repo,
    number: raw.number,
    headRepo: raw.head_repo,
    headRef: raw.head_ref,
    headSha: raw.head_sha,
    author: raw.author,
    prState: state,
    prUpdatedAt: raw.pr_updated_at,
    deliveryServerId: server,
    deliveryThreadId: raw.delivery_thread_id,
    linkKind: kind,
    linkConfirmedAt: raw.link_confirmed_at,
    conflictChat: raw.conflict_chat,
    conflictSince: raw.conflict_since,
    claimProblem: raw.claim_problem,
    branchHint: raw.branch_hint,
    provenanceGap: raw.provenance_gap === 1,
    unlinkedSince: raw.unlinked_since,
    observedAt: raw.observed_at,
  };
}

export type LinkDecision =
  | { kind: "claim"; serverId: ServerId; threadId: string }
  | { kind: "kept"; conflict: string | null }
  | { kind: "none"; problem: string | null; claimants?: string | null };

export interface CheckoutClaimObservation {
  readonly pull: PullRequest;
  readonly candidates: readonly { chat: ClaimingChat; claim: Claim }[];
}

export class PrStore {
  readonly #db: Database.Database;
  readonly #policy: () => RepoPolicy;
  #checkoutClaims = new Map<string, CheckoutClaimObservation>();
  #checkoutClaimsAt: number | null = null;

  constructor(db: Database.Database, policy: () => RepoPolicy = () => repoPolicy([], [])) {
    this.#db = db;
    this.#policy = policy;
  }

  #active(links: PrLinkRow[]): PrLinkRow[] {
    const policy = this.#policy();
    return links.filter((link) => !isExcludedRepo(policy, link.repo));
  }

  batch<T>(work: () => T): T {
    return this.#db.transaction(work)();
  }

  observeCheckoutClaims(observations: readonly CheckoutClaimObservation[], at: number): void {
    this.#checkoutClaims = new Map(
      observations.map((seen) => [`${seen.pull.repo}#${seen.pull.number}`, seen]),
    );
    this.#checkoutClaimsAt = at;
  }

  hasCheckoutClaim(link: PrLinkRow, serverId: ServerId, threadId: string): boolean {
    if (this.#checkoutClaimsAt !== link.observedAt) return false;
    const seen = this.#checkoutClaims.get(`${link.repo}#${link.number}`);
    const policy = this.#policy();
    return (
      seen?.candidates.some(
        ({ chat, claim }) =>
          chat.serverId === serverId &&
          chat.threadId === threadId &&
          checkClaim(policy, chat, claim, seen.pull).ok,
      ) ?? false
    );
  }

  cursor(repo: string): number | null {
    const row = this.#db
      .prepare(`SELECT pulls_seen_until FROM repo_cursors WHERE repo = ?`)
      .get(repo) as { pulls_seen_until: number } | undefined;
    return row?.pulls_seen_until ?? null;
  }

  setCursor(repo: string, value: number): void {
    this.#db
      .prepare(
        `INSERT INTO repo_cursors (repo, pulls_seen_until) VALUES (?, ?)
         ON CONFLICT (repo) DO UPDATE SET pulls_seen_until = excluded.pulls_seen_until`,
      )
      .run(repo, value);
  }

  toReread(repo: string, closedWithinMs: number, now: number): number[] {
    const rows = this.#db
      .prepare(
        `SELECT number FROM pr_links WHERE repo = ? AND (pr_state = 'open' OR pr_updated_at >= ?)`,
      )
      .all(repo, now - closedWithinMs) as Array<{ number: number }>;
    return rows.map((row) => row.number);
  }

  // A reread that failed counts as a look, so the next pass starts with the pull requests after it.
  rereadFailed(repo: string, number: number, now: number): void {
    this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO pr_reread_failures (repo, number, failed_at) VALUES (?, ?, ?)
           ON CONFLICT (repo, number) DO UPDATE SET failed_at = excluded.failed_at`,
        )
        .run(repo, number, now);
      this.#db
        .prepare(`DELETE FROM pr_reread_failures WHERE failed_at < ?`)
        .run(now - REREAD_FAILURE_KEPT_MS);
    })();
  }

  lastLook(repo: string, number: number): number {
    const row = this.#db
      .prepare(
        `SELECT MAX(
           COALESCE((SELECT observed_at FROM pr_links WHERE repo = @repo AND number = @number), 0),
           COALESCE((SELECT failed_at FROM pr_reread_failures WHERE repo = @repo AND number = @number), 0)
         ) AS at`,
      )
      .get({ repo, number }) as { at: number };
    return row.at;
  }

  get(repo: string, number: number): PrLinkRow | null {
    const raw = this.#db
      .prepare(`SELECT * FROM pr_links WHERE repo = ? AND number = ?`)
      .get(repo, number) as RawLink | undefined;
    if (raw === undefined) return null;
    const [link] = this.#active([toLink(raw)]);
    return link ?? null;
  }

  forThread(serverId: ServerId, threadId: string): PrLinkRow[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM pr_links WHERE delivery_server_id = ? AND delivery_thread_id = ? ORDER BY repo, number`,
      )
      .all(serverId, threadId) as RawLink[];
    return this.#active(rows.map(toLink));
  }

  all(): PrLinkRow[] {
    return this.#active(
      (
        this.#db.prepare(`SELECT * FROM pr_links ORDER BY pr_updated_at DESC`).all() as RawLink[]
      ).map(toLink),
    );
  }

  record(pull: PullRequest, decision: LinkDecision, branchHint: string | null, now: number): void {
    const current = this.get(pull.repo, pull.number);
    const manual = current?.linkKind === "manual";
    const kept = decision.kind === "kept" && current?.linkKind === "claim";
    const delivery =
      manual || kept
        ? { server: current.deliveryServerId, thread: current.deliveryThreadId }
        : decision.kind === "claim"
          ? { server: decision.serverId, thread: decision.threadId }
          : { server: null, thread: null };
    const confirmedAt =
      decision.kind === "claim" && !manual ? now : kept ? current.linkConfirmedAt : null;
    this.#db
      .prepare(
        `INSERT INTO pr_links (repo, number, head_repo, head_ref, head_sha, author, pr_state, pr_updated_at, draft,base_ref,
           delivery_server_id, delivery_thread_id, link_kind, link_confirmed_at, conflict_chat, conflict_since,
           claim_problem, claim_checked_at, branch_hint, observed_at, unlinked_since)
         VALUES (@repo, @number, @headRepo, @headRef, @headSha, @author, @state, @updatedAt,@draft,@baseRef, @server, @thread,
           @kind, @confirmedAt, @conflict, CASE WHEN @conflict IS NULL THEN NULL ELSE @now END, @problem, @now,
           @hint, @now, CASE WHEN @thread IS NULL THEN @now ELSE NULL END)
         ON CONFLICT (repo, number) DO UPDATE SET
           head_repo = @headRepo, head_ref = @headRef, head_sha = @headSha, author = @author,
           draft=@draft,base_ref=@baseRef,pr_state = @state, pr_updated_at = @updatedAt, delivery_server_id = @server,
           delivery_thread_id = @thread, link_kind = @kind, link_confirmed_at = @confirmedAt,
           conflict_chat = @conflict,
           conflict_since = CASE WHEN @conflict IS NULL THEN NULL
             WHEN pr_links.conflict_chat IS @conflict THEN pr_links.conflict_since ELSE @now END,
           claim_problem = @problem,
           claim_checked_at = @now, branch_hint = @hint, observed_at = @now,
           unlinked_since = CASE WHEN @thread IS NULL THEN COALESCE(pr_links.unlinked_since, @now) ELSE NULL END`,
      )
      .run({
        draft: pull.draft === false ? 0 : 1,
        baseRef: pull.baseRef ?? "",
        repo: pull.repo,
        number: pull.number,
        headRepo: pull.headRepo,
        headRef: pull.headRef,
        headSha: pull.headSha,
        author: pull.author,
        state: pull.state,
        updatedAt: pull.updatedAt,
        server: delivery.server,
        thread: delivery.thread,
        kind: manual ? "manual" : decision.kind === "claim" || kept ? "claim" : null,
        confirmedAt,
        conflict:
          pull.state !== "open"
            ? null
            : kept
              ? decision.conflict
              : decision.kind === "none" && !manual
                ? (decision.claimants ?? null)
                : null,
        problem: decision.kind === "none" ? decision.problem : null,
        hint: branchHint,
        now,
      });
  }

  choice(repo: string, number: number): ClaimChoice | null {
    const row = this.#db
      .prepare(
        `SELECT head_sha, claimants, chosen FROM pr_claim_choices WHERE repo = ? AND number = ?`,
      )
      .get(repo, number) as { head_sha: string; claimants: string; chosen: string } | undefined;
    return row === undefined
      ? null
      : { head: row.head_sha, claimants: row.claimants.split(","), chosen: row.chosen };
  }

  // Every stored claimant and the chat of every open claim link, with each pull request it holds.
  knownChats(): { serverId: string; threadId: string; repo: string; number: number }[] {
    return (
      this.#db
        .prepare(
          `SELECT server_id, thread_id, repo, number FROM pr_claimants
           UNION
           SELECT delivery_server_id, delivery_thread_id, repo, number FROM pr_links
           WHERE link_kind = 'claim' AND pr_state = 'open'
             AND delivery_server_id IS NOT NULL AND delivery_thread_id IS NOT NULL`,
        )
        .all() as { server_id: string; thread_id: string; repo: string; number: number }[]
    ).map((row) => ({
      serverId: row.server_id,
      threadId: row.thread_id,
      repo: row.repo,
      number: row.number,
    }));
  }

  claimants(repo: string, number: number): string[] {
    return (
      this.#db
        .prepare(`SELECT server_id, thread_id FROM pr_claimants WHERE repo = ? AND number = ?`)
        .all(repo, number) as { server_id: string; thread_id: string }[]
    ).map((row) => `${row.server_id}:${row.thread_id}`);
  }

  // `holding`: chats read with a valid claim on this PR; `withdrawn`: chats read without one.
  observeClaimants(
    repo: string,
    number: number,
    holding: readonly string[],
    withdrawn: readonly string[],
  ): void {
    const insert = this.#db.prepare(
      `INSERT OR IGNORE INTO pr_claimants (repo, number, server_id, thread_id) VALUES (?, ?, ?, ?)`,
    );
    const remove = this.#db.prepare(
      `DELETE FROM pr_claimants WHERE repo = ? AND number = ? AND server_id = ? AND thread_id = ?`,
    );
    for (const chat of holding) {
      const { serverId, threadId } = chatParts(chat);
      insert.run(repo, number, serverId, threadId);
    }
    for (const chat of withdrawn) {
      const { serverId, threadId } = chatParts(chat);
      remove.run(repo, number, serverId, threadId);
    }
  }

  // Every stored claimant, and the chat of every stored choice, read in this pass without any claim
  // on the pull request has withdrawn, also when the pull request itself could not be read.
  withdrawUnclaimed(read: ReadonlySet<string>, claiming: ReadonlySet<string>): void {
    const withdrew = (repo: string, number: number, chat: string) =>
      read.has(chat) && !claiming.has(`${repo}#${number}@${chat}`);
    const claimants = this.#db
      .prepare(`SELECT repo, number, server_id, thread_id FROM pr_claimants`)
      .all() as { repo: string; number: number; server_id: string; thread_id: string }[];
    for (const row of claimants) {
      const chat = `${row.server_id}:${row.thread_id}`;
      if (withdrew(row.repo, row.number, chat))
        this.observeClaimants(row.repo, row.number, [], [chat]);
    }
    const choices = this.#db.prepare(`SELECT repo, number, chosen FROM pr_claim_choices`).all() as {
      repo: string;
      number: number;
      chosen: string;
    }[];
    for (const row of choices)
      if (withdrew(row.repo, row.number, row.chosen)) this.forgetChoice(row.repo, row.number);
  }

  forgetChoice(repo: string, number: number): void {
    this.#db
      .prepare(`DELETE FROM pr_claim_choices WHERE repo = ? AND number = ?`)
      .run(repo, number);
  }

  // The owner chose `chosen` among the claimants of this head: a confirmed claim link to it, and a
  // choice the next passes keep while the head and the claimants stay.
  choose(
    repo: string,
    number: number,
    head: string,
    claimants: readonly string[],
    chosen: { serverId: ServerId; threadId: string },
    now: number,
  ): boolean {
    return this.#db.transaction(() => {
      const current = this.get(repo, number);
      if (current === null || current.headSha !== head) return false;
      // A card asked before a withdrawal was read may still offer the chat that withdrew.
      const known = new Set(this.claimants(repo, number));
      const chosenChat = `${chosen.serverId}:${chosen.threadId}`;
      if (!known.has(chosenChat)) return false;
      const listed = claimants.filter((chat) => known.has(chat));
      const moved =
        current.deliveryServerId !== chosen.serverId ||
        current.deliveryThreadId !== chosen.threadId;
      this.#db
        .prepare(
          `UPDATE pr_links SET link_kind = 'claim', delivery_server_id = ?, delivery_thread_id = ?,
             link_confirmed_at = ?, claim_problem = NULL, conflict_chat = NULL, conflict_since = NULL,
             unlinked_since = NULL
             WHERE repo = ? AND number = ?`,
        )
        .run(chosen.serverId, chosen.threadId, now, repo, number);
      this.#db
        .prepare(
          `INSERT INTO pr_claim_choices (repo, number, head_sha, claimants, chosen, chosen_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo, number) DO UPDATE SET head_sha = excluded.head_sha,
             claimants = excluded.claimants, chosen = excluded.chosen, chosen_at = excluded.chosen_at`,
        )
        .run(
          repo,
          number,
          head,
          [...new Set(listed)].toSorted().join(","),
          `${chosen.serverId}:${chosen.threadId}`,
          now,
        );
      if (moved) {
        this.#db
          .prepare(`DELETE FROM pr_provenance WHERE repo = ? AND number = ?`)
          .run(repo, number);
        this.#db
          .prepare(`DELETE FROM pr_claimant_reads WHERE repo = ? AND number = ?`)
          .run(repo, number);
      }
      return true;
    })();
  }

  setManualLink(repo: string, number: number, serverId: ServerId, threadId: string): boolean {
    const changes = this.#db
      .prepare(
        `UPDATE pr_links SET link_kind = 'manual', delivery_server_id = ?, delivery_thread_id = ?,
           claim_problem = NULL, conflict_chat = NULL, conflict_since = NULL, unlinked_since = NULL
           WHERE repo = ? AND number = ?`,
      )
      .run(serverId, threadId, repo, number).changes;
    if (changes === 1) {
      this.#db.prepare(`DELETE FROM pr_provenance WHERE repo = ? AND number = ?`).run(repo, number);
      this.#db
        .prepare(`DELETE FROM pr_claimant_reads WHERE repo = ? AND number = ?`)
        .run(repo, number);
    }
    return changes === 1;
  }

  observeChatModel(
    repo: string,
    number: number,
    claimant: Claimant & { readonly providerId: string },
    model: string,
    now: number,
  ): void {
    this.#db.transaction(() => {
      this.#db
        .prepare(
          `INSERT INTO pr_provenance (repo, number, provider_id, model, first_seen_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (repo, number, provider_id, model) DO UPDATE SET last_seen_at = excluded.last_seen_at`,
        )
        .run(repo, number, claimant.providerId, model, now, now);
      this.#claimantRead(repo, number, claimant, 0);
    })();
  }

  // `claimant` is null when the link names no task.
  markChatModelGap(repo: string, number: number, claimant: Claimant | null): void {
    this.#db.transaction(() => {
      this.#db
        .prepare(`UPDATE pr_links SET provenance_gap = 1 WHERE repo = ? AND number = ?`)
        .run(repo, number);
      if (claimant !== null) this.#claimantRead(repo, number, claimant, 1);
    })();
  }

  #claimantRead(repo: string, number: number, claimant: Claimant, gap: 0 | 1): void {
    this.#db
      .prepare(
        `INSERT INTO pr_claimant_reads (repo, number, server_id, thread_id, provider_id, gap)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (repo, number, server_id, thread_id) DO UPDATE SET
           provider_id = COALESCE(provider_id, excluded.provider_id), gap = MAX(gap, excluded.gap)`,
      )
      .run(repo, number, claimant.serverId, claimant.threadId, claimant.providerId, gap);
  }

  chatModels(repo: string, number: number): ChatModelRow[] {
    const rows = this.#db
      .prepare(
        `SELECT provider_id, model, first_seen_at, last_seen_at FROM pr_provenance
         WHERE repo = ? AND number = ? ORDER BY first_seen_at`,
      )
      .all(repo, number) as Array<{
      provider_id: string;
      model: string;
      first_seen_at: number;
      last_seen_at: number;
    }>;
    return rows.map((row) => ({
      providerId: row.provider_id,
      model: row.model,
      firstSeenAt: row.first_seen_at,
      lastSeenAt: row.last_seen_at,
    }));
  }
}
