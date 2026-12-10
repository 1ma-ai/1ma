import type Database from "better-sqlite3";
import {
  type GhMergeResult,
  type GhRate,
  type GhRequest,
  type GhResult,
  ghPath,
} from "../host-contract.js";
import { type GhApi, GitHubWaiting, type WaitReason } from "./reader.js";

export { GitHubWaiting, type WaitReason };

// The plugin leaves the last requests of the account's hourly window to the agents that push and
// open pull requests with the same account.
export const RESERVE = 200;
// No GitHub window is longer than an hour; a reset further away is a bad header.
export const MAX_RESET_WAIT_MS = 61 * 60_000;
// GitHub's Retry-After is honoured as sent, up to a bound against a garbage header.
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
const SECONDARY_FIRST_MS = 60_000;
const SECONDARY_MAX_MS = 15 * 60_000;
const ETAG_ENTRIES = 500;
// Design step 2 §14 and step 5 B6: answers other than 304 the plugin spends per rolling hour.
export const HOURLY_SHARE = 1_200;
const HOUR_MS = 60 * 60_000;
const MINUTE_MS = 60_000;

// `withdrawn`: the caller's own check, run inside the slot, no longer allows the merge.
export type GateMergeResult = GhMergeResult | { status: "withdrawn"; reason: string };

interface LimitRow {
  until: number;
  reason: string;
  streak: number;
}

// Ops whose answer has no `--jq` filter, so a 304 can stand in for the cached body.
function conditional(request: GhRequest, etag: string | undefined): GhRequest | null {
  switch (request.op) {
    case "pull":
    case "recentPulls":
    case "mainHead":
      return etag === undefined ? request : { ...request, ifNoneMatch: etag };
    default:
      return null;
  }
}

export class GitHubGate {
  readonly #db: Database.Database;
  readonly #inner: GhApi;
  readonly #now: () => number;
  readonly #etags = new Map<string, { etag: string; body: string }>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(db: Database.Database, inner: GhApi, now: () => number = Date.now) {
    this.#db = db;
    this.#inner = inner;
    this.#now = now;
  }

  waiting(): { until: number; reason: WaitReason } | null {
    const row = this.#row();
    if (row === undefined || row.until <= this.#now()) return null;
    return { until: row.until, reason: row.reason as WaitReason };
  }

  // `bounded` reads (the PR pass) stop when the hourly share is used up; the others only count.
  // Lists stay open: they show new pull requests, and an unchanged list answers 304 for free.
  api(bounded = false): GhApi {
    return (request, signal) => this.#serial(() => this.#read(request, signal, bounded));
  }

  // `prepare` runs inside the slot before the caller's last check, so nothing the plugin awaits
  // lies between that check and the request.
  merge<T>(
    prepare: () => Promise<T>,
    send: (prepared: T) => Promise<GhMergeResult>,
    unsendable: () => string | null,
  ): Promise<GateMergeResult> {
    return this.#serial(async (): Promise<GateMergeResult> => {
      if (this.waiting() !== null) return { status: "refused", reason: "github_limit" };
      const prepared = await prepare();
      const why = unsendable();
      if (why !== null) return { status: "withdrawn", reason: why };
      const answer = await send(prepared);
      if (answer.status === "answered") this.#learn(answer.httpStatus, answer.rate, answer.message);
      return answer;
    });
  }

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #read(request: GhRequest, signal: AbortSignal, bounded: boolean): Promise<GhResult> {
    signal.throwIfAborted();
    const wait = this.waiting();
    if (wait !== null) throw new GitHubWaiting(wait.until, wait.reason);
    if (bounded && request.op !== "recentPulls") {
      const spent = this.#spent();
      if (spent.count >= HOURLY_SHARE) throw new GitHubWaiting(spent.freesAt, "budget");
    }
    const key = conditional(request, undefined) === null ? null : ghPath(request);
    const cached = key === null ? undefined : this.#etags.get(key);
    const result = await this.#inner(conditional(request, cached?.etag) ?? request, signal);
    if (result.status !== "not_modified") this.#spend();
    if (result.status === "not_modified") {
      this.#learn(304, result.rate, "");
      if (key === null || cached === undefined)
        return { status: "error", message: "GitHub answered 304 to a request without an ETag" };
      this.#etags.delete(key);
      this.#etags.set(key, cached);
      return { status: "ok", body: cached.body, httpStatus: 304 };
    }
    this.#learn(result.httpStatus, result.rate, result.status === "error" ? result.message : "");
    if (key !== null && result.status === "ok") {
      this.#etags.delete(key);
      if (result.etag !== undefined) {
        this.#etags.set(key, { etag: result.etag, body: result.body });
        const oldest = this.#etags.keys().next();
        if (this.#etags.size > ETAG_ENTRIES && !oldest.done) this.#etags.delete(oldest.value);
      }
    }
    return result;
  }

  #learn(status: number | undefined, rate: GhRate | undefined, message: string): void {
    const now = this.#now();
    const row = this.#row();
    const proposed: Array<{ until: number; reason: WaitReason }> = [];
    let streak = 0;
    // A reset GitHub names in whole seconds has passed once its second has begun; the extra
    // second is only a margin for a reset still ahead.
    const reset =
      rate?.reset === undefined || rate.reset * 1000 <= now
        ? null
        : Math.min(rate.reset * 1000 + 1000, now + MAX_RESET_WAIT_MS);
    if (status === 403 || status === 429) {
      if (rate?.retryAfter !== undefined && rate.retryAfter > 0)
        proposed.push({
          until: now + Math.min(rate.retryAfter * 1000, MAX_RETRY_AFTER_MS),
          reason: "secondary",
        });
      if (rate?.remaining === 0 && reset !== null)
        proposed.push({ until: reset, reason: "primary" });
      if (proposed.length === 0 && (status === 429 || /rate limit|abuse/i.test(message))) {
        streak = (row?.streak ?? 0) + 1;
        const backoff = Math.min(SECONDARY_FIRST_MS * 2 ** (streak - 1), SECONDARY_MAX_MS);
        proposed.push({ until: now + backoff, reason: "secondary" });
      }
    } else if (
      status !== undefined &&
      status < 400 &&
      rate?.remaining !== undefined &&
      rate.remaining <= RESERVE &&
      reset !== null &&
      rate.resource === "core"
    ) {
      proposed.push({ until: reset, reason: "reserve" });
    }
    if (row !== undefined && row.until > now)
      proposed.push({ until: row.until, reason: row.reason as WaitReason });
    const latest = proposed.reduce<{ until: number; reason: WaitReason } | null>(
      (best, next) => (best === null || next.until > best.until ? next : best),
      null,
    );
    const success = status !== undefined && status < 400;
    if (latest !== null && latest.until > now) {
      this.#db
        .prepare(
          `INSERT INTO github_limit (id, until, reason, streak, updated_at) VALUES (1, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET until=excluded.until, reason=excluded.reason,
             streak=excluded.streak, updated_at=excluded.updated_at`,
        )
        .run(latest.until, latest.reason, success ? 0 : Math.max(streak, row?.streak ?? 0), now);
    } else if (success && row !== undefined && row.streak > 0) {
      this.#db.prepare("UPDATE github_limit SET streak = 0, updated_at = ? WHERE id = 1").run(now);
    }
  }

  // A minute's answers leave the rolling hour when that whole minute is an hour old.
  #spent(): { count: number; freesAt: number } {
    const first = Math.floor((this.#now() - HOUR_MS) / MINUTE_MS);
    const row = this.#db
      .prepare(
        "SELECT COALESCE(SUM(count), 0) AS count, MIN(minute) AS oldest FROM github_spend WHERE minute >= ?",
      )
      .get(first) as { count: number; oldest: number | null };
    return { count: row.count, freesAt: ((row.oldest ?? first) + 1) * MINUTE_MS + HOUR_MS };
  }

  #spend(): void {
    const minute = Math.floor(this.#now() / MINUTE_MS);
    this.#db.transaction(() => {
      this.#db
        .prepare(
          "INSERT INTO github_spend (minute, count) VALUES (?, 1) ON CONFLICT (minute) DO UPDATE SET count = count + 1",
        )
        .run(minute);
      this.#db.prepare("DELETE FROM github_spend WHERE minute < ?").run(minute - 60);
    })();
  }

  #row(): LimitRow | undefined {
    return this.#db.prepare("SELECT until, reason, streak FROM github_limit WHERE id = 1").get() as
      | LimitRow
      | undefined;
  }
}
