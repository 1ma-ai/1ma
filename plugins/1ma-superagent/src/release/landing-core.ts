import type { BuildVerdict } from "./build-verdict.mjs";
import {
  type Attempt,
  type InstallRecord,
  type LivePlugin,
  blockingFailure,
  installedCommits,
  recordVerified,
  trusted,
} from "./install-record.mjs";

export const RETRY_AFTER_NOT_RUN_MS = 2 * 60_000;
export const RETRY_AFTER_BLOCKED_MS = 30 * 60_000;
export const MISSING_BUILD_MS = 30 * 60_000;
export const DETAIL_FRESH_MS = 10 * 60_000;
export const SCAN_LIMIT = 5;
export const REPORT_LIMIT = 3;
export const MERGEABLE_STATES: readonly string[] = ["clean", "unstable", "has_hooks"];

export type StopReason =
  | { kind: "ended_without_result"; commit: string }
  | { kind: "not_restored"; commit: string; plugins: readonly string[] };

export type LandingEnd =
  | { state: "done" }
  | { state: "failed" }
  | { state: "not_run"; retryAfterMs: number; blocked: boolean }
  | { state: "stopped"; stop: StopReason };

export function outcomeOf(entry: Attempt | undefined): LandingEnd {
  if (entry === undefined) return notRun(false);
  if (entry.phase === "preparing") return notRun(false);
  if (entry.phase === "installing" || entry.outcome === "interrupted")
    return { state: "stopped", stop: { kind: "ended_without_result", commit: entry.commit } };
  switch (entry.outcome) {
    case "done":
      return { state: "done" };
    case "failed":
      return { state: "failed" };
    case "not_restored":
      return {
        state: "stopped",
        stop: { kind: "not_restored", commit: entry.commit, plugins: entry.plugins },
      };
    default:
      return notRun(entry.cause === "blocked");
  }
}

function notRun(blocked: boolean): LandingEnd {
  return {
    state: "not_run",
    retryAfterMs: blocked ? RETRY_AFTER_BLOCKED_MS : RETRY_AFTER_NOT_RUN_MS,
    blocked,
  };
}

export type Report = {
  tell: "on_server" | "failed" | "not_restored" | null;
  incident: boolean;
  stop: StopReason | null;
};

export function reportOf(entry: Attempt): Report | null {
  if (entry.phase !== "ended") return null;
  switch (entry.outcome) {
    case "done":
      return { tell: "on_server", incident: false, stop: null };
    case "failed":
      return entry.cause === "prepare"
        ? { tell: null, incident: true, stop: null }
        : { tell: "failed", incident: false, stop: null };
    case "not_restored":
    case "interrupted": {
      const end = outcomeOf(entry);
      return {
        tell: entry.outcome === "not_restored" ? "not_restored" : null,
        incident: true,
        stop: end.state === "stopped" ? end.stop : null,
      };
    }
    default:
      return null;
  }
}

export function owedReports(record: InstallRecord, reported: ReadonlySet<string>): Attempt[] {
  return record.attempts.filter(
    (attempt) => reportOf(attempt) !== null && !reported.has(attempt.id),
  );
}

export function outstanding(record: InstallRecord, reported: ReadonlySet<string>): Attempt[] {
  return owedReports(record, reported).slice(0, REPORT_LIMIT);
}

export function bootstrapReported(record: InstallRecord): string[] {
  return record.attempts
    .filter((attempt) => attempt.phase === "ended")
    .map((attempt) => attempt.id);
}

// `limit`: the read was not sent because of a GitHub limit, which ends at `until`.
export interface GitHubLimit {
  readonly until: number;
  readonly reason: string;
}

export type Read<T> = { ok: true; value: T } | { ok: false; fact: string; limit?: GitHubLimit };

export type Chain =
  | { offMain: true; commit: string }
  | { offMain: false; base: string; commits: readonly string[] };

export interface PrDetail {
  readonly open: boolean;
  readonly draft: boolean;
  readonly base: string;
  readonly head: string;
  readonly mergeable: string;
}

export interface ReadyPr {
  readonly pr: number;
  readonly head: string;
  readonly backoffUntil: number | null;
  readonly detail: PrDetail | null;
  readonly detailAt: number | null;
}

export interface Reads {
  main(): Promise<Read<string>>;
  build(sha: string): Promise<Read<BuildVerdict>>;
  chain(installed: readonly string[], main: string): Promise<Read<Chain>>;
  plugins(): Promise<Read<readonly LivePlugin[]>>;
  pr(pr: number): Promise<Read<PrDetail>>;
  contains(head: string, main: string): Promise<Read<boolean>>;
}

export interface Retryable {
  readonly attempt: { id: string; commit: string } | null;
  readonly backoffs: readonly number[];
  readonly retryAt: boolean;
}

export const NOTHING_TO_RETRY: Retryable = { attempt: null, backoffs: [], retryAt: false };

export interface LocalFacts {
  readonly now: number;
  readonly landing: boolean;
  readonly hold: { reason: string | null } | null;
  readonly record: InstallRecord | null;
  readonly permissions: ReadonlySet<string>;
  readonly retryAt: { at: number; blocked: boolean } | null;
  readonly reported: ReadonlySet<string>;
  readonly previousRetryable: Retryable;
  readonly missingSince: { sha: string; since: number } | null;
  readonly ready: readonly ReadyPr[];
}

export type NotDeployableCause = "failed" | "prepare_failed" | "red" | "missing";

export type SkipReason =
  | "backoff"
  | "not_read"
  | "closed"
  | "draft"
  | "base"
  | "head_changed"
  | "conflict"
  | "blocked"
  | "unknown_mergeability"
  | "not_based_on_main";

export type Line =
  | { kind: "landing" }
  | { kind: "held"; reason: string | null }
  | { kind: "unreadable"; fact: string }
  | { kind: "github_limit"; until: number; reason: string }
  | { kind: "record_unknown" }
  | { kind: "stop_pending"; commit: string }
  | { kind: "off_main"; commit: string }
  | { kind: "retry_at"; at: number; blocked: boolean }
  | { kind: "up_to_date"; sha: string }
  | { kind: "build_running"; sha: string }
  | { kind: "build_missing"; sha: string; since: number }
  | { kind: "none_mergeable"; skipped: readonly { pr: number; reason: SkipReason }[] }
  | { kind: "not_deployable"; sha: string; cause: NotDeployableCause; reason: string | null }
  | { kind: "merging"; pr: number; sha: string }
  | { kind: "deploying"; sha: string };

export type Action =
  | { kind: "idle" }
  | { kind: "wait" }
  | { kind: "merge"; pr: number; head: string; main: string; gate: "normal" | "repair" }
  | { kind: "deploy"; commit: string; retryOf: string | null };

export interface Observed {
  builds: [string, BuildVerdict][];
  details: [number, PrDetail][];
  mismatch: boolean;
  main: string | null;
}

export interface Decision {
  readonly action: Action;
  readonly line: Line;
  readonly retryable: Retryable;
  readonly observed: Observed;
}

class Unreadable {
  constructor(
    readonly fact: string,
    readonly limit: GitHubLimit | undefined,
  ) {}
}

async function need<T>(read: Promise<Read<T>>): Promise<T> {
  const result = await read;
  if (!result.ok) throw new Unreadable(result.fact, result.limit);
  return result.value;
}

export async function decide(local: LocalFacts, reads: Reads): Promise<Decision> {
  const observed: Observed = { builds: [], details: [], mismatch: false, main: null };
  let retryable: Retryable = { ...NOTHING_TO_RETRY, backoffs: activeBackoffs(local) };
  const done = (action: Action, line: Line): Decision => ({ action, line, retryable, observed });
  const wait = (line: Line) => done({ kind: "wait" }, line);

  if (local.landing) return { ...wait({ kind: "landing" }), retryable: local.previousRetryable };
  if (local.hold !== null)
    return {
      ...wait({ kind: "held", reason: local.hold.reason }),
      retryable: local.previousRetryable,
    };
  const record = local.record;
  if (record === null) return wait({ kind: "record_unknown" });
  const attempts = owedReports(record, local.reported);
  const owed = attempts.length > 0;
  const stopping = attempts.find((attempt) => (reportOf(attempt)?.stop ?? null) !== null);
  if (stopping !== undefined) return wait({ kind: "stop_pending", commit: stopping.commit });
  if (local.retryAt !== null && local.retryAt.at > local.now) {
    retryable = { ...retryable, retryAt: true };
    return wait({ kind: "retry_at", at: local.retryAt.at, blocked: local.retryAt.blocked });
  }

  const builds = new Map<string, BuildVerdict>();
  const build = async (sha: string) => {
    const known = builds.get(sha);
    if (known !== undefined) return known;
    const verdict = await need(reads.build(sha));
    builds.set(sha, verdict);
    observed.builds.push([sha, verdict]);
    return verdict;
  };
  const failure = (sha: string) => {
    const attempt = blockingFailure(record, sha);
    return attempt !== null && !local.permissions.has(attempt.id) ? attempt : null;
  };
  const missingSince = (sha: string) =>
    local.missingSince?.sha === sha ? local.missingSince.since : local.now;
  const notDeployableCause = (main: string): NotDeployableCause | null => {
    const failed = failure(main);
    if (failed !== null) return failed.cause === "prepare" ? "prepare_failed" : "failed";
    const verdict = builds.get(main);
    if (verdict === "red") return "red";
    if (verdict === "none" && local.now - missingSince(main) >= MISSING_BUILD_MS) return "missing";
    return null;
  };
  const waitForBuild = (main: string) =>
    builds.get(main) === "none"
      ? wait({ kind: "build_missing", sha: main, since: missingSince(main) })
      : wait({ kind: "build_running", sha: main });

  try {
    const main = await need(reads.main());
    observed.main = main;
    let live: readonly LivePlugin[] | null = null;

    if (recordVerified(record, main)) {
      if (owed) return wait({ kind: "up_to_date", sha: main });
      if (local.ready.length === 0)
        return done({ kind: "idle" }, { kind: "up_to_date", sha: main });
      const verdict = await build(main);
      const cause = notDeployableCause(main);
      if (cause !== null) return await gate("repair", main, cause);
      if (verdict !== "green") return waitForBuild(main);
      const found = await scan("normal", main);
      if (found.candidate === null) return wait({ kind: "none_mergeable", skipped: found.skipped });
      live = await need(reads.plugins());
      if (trusted(record, main, live)) return merge("normal", main, found.candidate);
      observed.mismatch = true;
    }

    const chain = await need(reads.chain(installedCommits(record), main));
    if (chain.offMain) return wait({ kind: "off_main", commit: chain.commit });
    const base = chain.base;
    const candidates = [...chain.commits];
    const baseTrusted = live === null ? recordVerified(record, base) : trusted(record, base, live);
    if (!baseTrusted) candidates.push(base);
    for (const commit of candidates) {
      const failed = failure(commit);
      if (failed !== null) {
        if (retryable.attempt === null)
          retryable = { ...retryable, attempt: { id: failed.id, commit } };
        continue;
      }
      if ((await build(commit)) === "green") {
        const permitted = blockingFailure(record, commit);
        return done(
          { kind: "deploy", commit, retryOf: permitted?.id ?? null },
          { kind: "deploying", sha: commit },
        );
      }
    }
    if (!builds.has(main) && failure(main) === null) await build(main);
    const cause = notDeployableCause(main);
    if (cause !== null) return await gate("repair", main, cause);
    return waitForBuild(main);
  } catch (error) {
    if (error instanceof Unreadable)
      return wait(
        error.limit === undefined
          ? { kind: "unreadable", fact: error.fact }
          : { kind: "github_limit", until: error.limit.until, reason: error.limit.reason },
      );
    throw error;
  }

  async function gate(kind: "repair", main: string, cause: NotDeployableCause) {
    const failed = failure(main);
    const reason = failed === null ? null : (failed.reason ?? failed.cause);
    const line: Line = { kind: "not_deployable", sha: main, cause, reason };
    if (owed) return wait(line);
    const found = await scan(kind, main);
    if (found.candidate === null) return wait(line);
    return merge(kind, main, found.candidate);
  }

  function merge(kind: "normal" | "repair", main: string, candidate: ReadyPr): Decision {
    return done(
      { kind: "merge", pr: candidate.pr, head: candidate.head, main, gate: kind },
      { kind: "merging", pr: candidate.pr, sha: candidate.head },
    );
  }

  async function scan(kind: "normal" | "repair", main: string) {
    const eligible = local.ready.filter((pr) => !inBackoff(pr, local.now));
    const toRead = [...eligible]
      .map((pr, index) => ({ pr, index }))
      .sort((a, b) => (a.pr.detailAt ?? -1) - (b.pr.detailAt ?? -1) || a.index - b.index)
      .slice(0, SCAN_LIMIT)
      .map(({ pr }) => pr.pr);
    const details = new Map<number, PrDetail>();
    for (const pr of local.ready) {
      if (pr.detail !== null && pr.detailAt !== null && local.now - pr.detailAt <= DETAIL_FRESH_MS)
        details.set(pr.pr, pr.detail);
    }
    for (const pr of toRead) {
      const detail = await need(reads.pr(pr));
      details.set(pr, detail);
      observed.details.push([pr, detail]);
    }
    const skipped: { pr: number; reason: SkipReason }[] = [];
    for (const pr of local.ready) {
      const reason = inBackoff(pr, local.now) ? "backoff" : skipReason(pr, details.get(pr.pr));
      if (reason === null && kind === "repair" && !(await need(reads.contains(pr.head, main)))) {
        skipped.push({ pr: pr.pr, reason: "not_based_on_main" });
        continue;
      }
      if (reason === null) return { candidate: pr, skipped };
      skipped.push({ pr: pr.pr, reason });
    }
    return { candidate: null, skipped };
  }
}

function inBackoff(pr: ReadyPr, now: number): boolean {
  return pr.backoffUntil !== null && pr.backoffUntil > now;
}

function activeBackoffs(local: LocalFacts): number[] {
  return local.ready.filter((pr) => inBackoff(pr, local.now)).map((pr) => pr.pr);
}

function skipReason(pr: ReadyPr, detail: PrDetail | undefined): SkipReason | null {
  if (detail === undefined) return "not_read";
  if (!detail.open) return "closed";
  if (detail.draft) return "draft";
  if (detail.base !== "main") return "base";
  if (detail.head !== pr.head) return "head_changed";
  if (detail.mergeable === "dirty") return "conflict";
  if (detail.mergeable === "blocked") return "blocked";
  if (!MERGEABLE_STATES.includes(detail.mergeable)) return "unknown_mergeability";
  return null;
}

export type Command = "status" | "stop" | "continue" | "retry";

export interface CommandState {
  readonly landing:
    | { kind: "merge"; pr: number; sha: string }
    | { kind: "deploy"; sha: string }
    | null;
  // `person`: one of the holds is a person's Stop.
  readonly hold: { reason: string | null; person: boolean } | null;
  readonly decision: { line: Line; retryable: Retryable } | null;
}

export type Effect =
  | { kind: "none" }
  | { kind: "hold" }
  | { kind: "clear_hold" }
  | { kind: "grant"; retryable: Retryable };

export type Note =
  | { kind: "stopped_by_stop" }
  | { kind: "already_stopped" }
  | { kind: "continued" }
  | { kind: "not_stopped" }
  | { kind: "in_flight"; landing: "merge" | "deploy" }
  | { kind: "cleared"; retryable: Retryable; stillHeld: boolean }
  | { kind: "nothing_to_retry" };

export type StatusPart =
  | { kind: "landing"; landing: NonNullable<CommandState["landing"]> }
  | { kind: "held"; reason: string | null }
  | { kind: "before_stop"; line: Line }
  | { kind: "decision"; line: Line }
  | { kind: "no_decision" };

export interface CommandResult {
  readonly effect: Effect;
  readonly note: Note | null;
  readonly status: readonly StatusPart[];
}

export function statusOf(state: CommandState): StatusPart[] {
  if (state.landing !== null) {
    const parts: StatusPart[] = [{ kind: "landing", landing: state.landing }];
    if (state.hold !== null) parts.push({ kind: "held", reason: state.hold.reason });
    return parts;
  }
  if (state.hold !== null) {
    const parts: StatusPart[] = [{ kind: "held", reason: state.hold.reason }];
    if (state.decision !== null) parts.push({ kind: "before_stop", line: state.decision.line });
    return parts;
  }
  return [
    state.decision === null
      ? { kind: "no_decision" }
      : { kind: "decision", line: state.decision.line },
  ];
}

export function isEmpty(retryable: Retryable): boolean {
  return retryable.attempt === null && retryable.backoffs.length === 0 && !retryable.retryAt;
}

export function runCommand(state: CommandState, command: Command): CommandResult {
  const result = (effect: Effect, note: Note | null, after: CommandState): CommandResult => ({
    effect,
    note,
    status: statusOf(after),
  });
  switch (command) {
    case "status":
      return result({ kind: "none" }, null, state);
    case "stop":
      if (state.hold?.person) return result({ kind: "none" }, { kind: "already_stopped" }, state);
      return result(
        { kind: "hold" },
        { kind: "stopped_by_stop" },
        { ...state, hold: { reason: null, person: true } },
      );
    case "continue":
      if (state.hold === null) return result({ kind: "none" }, { kind: "not_stopped" }, state);
      return result({ kind: "clear_hold" }, { kind: "continued" }, { ...state, hold: null });
    case "retry": {
      if (state.landing !== null)
        return result({ kind: "none" }, { kind: "in_flight", landing: state.landing.kind }, state);
      const retryable = state.decision?.retryable ?? NOTHING_TO_RETRY;
      if (isEmpty(retryable)) return result({ kind: "none" }, { kind: "nothing_to_retry" }, state);
      return result(
        { kind: "grant", retryable },
        { kind: "cleared", retryable, stillHeld: state.hold !== null },
        state,
      );
    }
  }
}
