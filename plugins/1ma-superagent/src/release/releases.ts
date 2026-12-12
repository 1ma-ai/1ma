import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { landingStrings, strings, type CardLanguage } from "../../strings.js";
import type { PullRequest } from "../github/reader.js";
import type { TargetRefusal } from "../settings.js";
import { type Actor, actorName, type Target } from "./contract.js";
import { GithubLandings, type LandingIO } from "./landing.js";
import { releaseOutcomes } from "./outcomes.js";
import type {
  ActionRefusal,
  ReleaseAction,
  ReleaseTargetView,
  REVIEW_STATES,
} from "./panel-contract.js";
import { ready, type ReviewProgress } from "./reviews.js";
import {
  DEFAULT_TIMEOUTS,
  advanceRun,
  type PullState,
  type QueuedHead,
  type ReleaseDeps,
  type ReleaseHost,
} from "./run.js";
import { HOLD_CAUSES, holdGeneration, LandingStore, ReleaseStore, type RunRow } from "./store.js";

const TARGET_ID = /^[a-z0-9-]{1,64}$/;
const MESSAGE_TAIL = 1500;
const HELPER_LOOKUP_AFTER_MS = 5 * 60_000;
const NEEDS_HELP = ["undeliverable", "author_silent"];

export interface HelperRequest {
  repo: string;
  pr: number;
  head: string;
  findings: string;
}

export interface ReleaseIO {
  host: ReleaseHost;
  readPull(repo: string, pr: number): Promise<PullRequest>;
  language(): Promise<CardLanguage>;
  spawnHelper(target: Target, request: HelperRequest): Promise<string>;
  findHelper(repo: string, pr: number, head: string): Promise<string | null>;
  warn(message: string): void;
  changed(): void;
  // The incident tasks; without them an incident actor may do nothing.
  incidents?: {
    // What the target's incident task does, waits for or could not solve.
    note(target: Target): string | null;
    // Whether the actor's run still stands.
    live(actor: Extract<Actor, { kind: "incident" }>): boolean;
    // Whether a task answers a stop of the target.
    handles(target: Target): boolean;
  };
}

interface LatestReview {
  pr: number;
  head_sha: string;
  attempt_id: string;
  state: string;
  blockers_json: string;
  owner_attention: string | null;
  helper_thread: string | null;
  helper: number;
}

const joined = (waiting: string | null, note: string | null) =>
  note === null ? waiting : waiting === null || waiting === "" ? note : `${waiting}. ${note}`;

type ActResult = { ok: boolean; refusal: ActionRefusal | null; reply?: string };
const done: ActResult = { ok: true, refusal: null };
const PANEL: Actor = { kind: "panel" };
const AGENT_STATUS_ROWS = 10;
// Pass decisions kept per target for the incident prompt.
const PASS_LOG = 5;
const refuse = (refusal: ActionRefusal): ActResult => ({ ok: false, refusal });

const latestReviews = `
  SELECT p.number AS pr, p.head_sha, r.attempt_id, r.state, r.blockers_json, r.owner_attention,
    h.thread_id AS helper_thread, h.repo IS NOT NULL AS helper
  FROM pr_links p
  LEFT JOIN release_reviews r ON r.repo = p.repo AND r.pr = p.number AND r.head_sha = p.head_sha
    AND r.attempt = (SELECT MAX(x.attempt) FROM release_reviews x
      WHERE x.repo = p.repo AND x.pr = p.number AND x.head_sha = p.head_sha)
  LEFT JOIN release_helpers h ON h.repo = p.repo AND h.pr = p.number AND h.head_sha = p.head_sha
  WHERE p.repo = ? AND ${ready}`;

export function targetProblem(target: Target, refusal: TargetRefusal | null = null): string | null {
  if (!TARGET_ID.test(target.id)) return strings.targetIdProblem;
  if (refusal === "repo_changed") return landingStrings.repoChanged;
  if (refusal === "landing_changed") return landingStrings.landingChanged;
  if (refusal === "install_record") return landingStrings.installRecord;
  if (target.landing === "github") return null;
  if (!target.verify) return strings.targetCommandsProblem("verify");
  if (target.mode === "live" && (!target.deploy || !target.deployed)) {
    return strings.targetCommandsProblem("deploy, deployed");
  }
  return null;
}

// A passing verdict is `accepted` only once the head's reviews release it; until then more
// families review it.
function reviewState(row: LatestReview, counts: boolean): (typeof REVIEW_STATES)[number] {
  if (row.attempt_id === null) return "none";
  if (row.state === "failed") return "failed";
  if (row.state !== "done") return "reviewing";
  if (row.blockers_json !== "[]") return "blockers";
  return counts ? "accepted" : "reviewing";
}

function needsHelper(row: LatestReview): boolean {
  return (
    row.state === "done" &&
    row.blockers_json !== "[]" &&
    row.helper === 0 &&
    NEEDS_HELP.includes(row.owner_attention ?? "")
  );
}

function ref(repo: string, pr: number, head: string) {
  return `${repo}#${pr} ${head.slice(0, 10)}`;
}

export interface LandingWiring {
  readonly io: LandingIO;
  readonly signal: AbortSignal;
}

export class Releases {
  readonly store: ReleaseStore;
  private readonly landings: GithubLandings | null;

  constructor(
    private readonly db: Database.Database,
    private readonly targets: () => Target[],
    private readonly io: ReleaseIO,
    private readonly reviews: {
      retry(repo: string, pr: number, head: string): boolean;
      releases(repo: string, pr: number, head: string): boolean;
      progress(repo: string, pr: number, head: string): ReviewProgress | null;
    },
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = randomUUID,
    private readonly refusal: (targetId: string) => TargetRefusal | null = () => null,
    landing: LandingWiring | null = null,
  ) {
    this.store = new ReleaseStore(db);
    this.landings =
      landing === null
        ? null
        : new GithubLandings({
            db,
            store: new LandingStore(db),
            runs: this.store,
            io: landing.io,
            signal: landing.signal,
            usable: (targetId) => this.usable(targetId),
            now,
            newId,
          });
  }

  private problem(target: Target): string | null {
    return targetProblem(target, this.refusal(target.id));
  }

  private usable(targetId: string): Target | null {
    const target = this.targets().find((row) => row.id === targetId);
    return target !== undefined && this.problem(target) === null ? target : null;
  }

  queue(target: Target, observedAt: number): QueuedHead[] {
    return this.db
      .prepare<[string, number, string], QueuedHead>(
        `SELECT p.number AS pr, p.head_sha AS sha, r.attempt_id AS review FROM pr_links p
         JOIN release_reviews r ON r.repo = p.repo AND r.pr = p.number AND r.head_sha = p.head_sha
         WHERE p.repo = ? AND p.observed_at = ? AND p.link_confirmed_at IS NOT NULL AND ${ready}
           AND r.attempt = (SELECT MAX(x.attempt) FROM release_reviews x
             WHERE x.repo = r.repo AND x.pr = r.pr AND x.head_sha = r.head_sha)
           AND r.state = 'done' AND r.blockers_json = '[]'
           AND NOT EXISTS (SELECT 1 FROM release_runs run, json_each(run.heads_json) j
             WHERE run.target_id = ? AND run.outcome IN ('released', 'reverted')
               AND json_extract(j.value, '$.pr') = p.number
               AND json_extract(j.value, '$.sha') = p.head_sha
               AND json_extract(j.value, '$.merge') = 'merged')
         ORDER BY p.number`,
      )
      .all(target.repo, observedAt, target.id)
      .filter((head) => this.reviews.releases(target.repo, head.pr, head.sha));
  }

  async pass(observedAt: number, admitted: () => boolean): Promise<void> {
    try {
      for (const target of this.targets()) {
        if (!admitted()) return;
        await this.advance(target, observedAt, admitted);
      }
      if (!admitted()) return;
      await this.report();
      await this.bindHelpers();
      await this.startHelpers(admitted);
      await this.cleanup(admitted);
    } finally {
      this.io.changed();
    }
  }

  private async advance(target: Target, observedAt: number, admitted: () => boolean) {
    const problem = this.problem(target);
    if (problem !== null) {
      this.recordPass(target.id, "problem", problem);
      return;
    }
    if (target.landing === "github") {
      if (this.landings === null) return;
      await this.landings.pass(target, () => this.queue(target, observedAt), admitted);
      this.recordPass(target.id, "landing", null);
      return;
    }
    const result = await advanceRun(this.deps(target, observedAt), target.id);
    this.recordPass(target.id, result.action, result.detail);
  }

  private deps(target: Target, observedAt: number): ReleaseDeps {
    return {
      store: this.store,
      host: this.io.host,
      config: {
        repo: target.repo,
        repoPath: target.repoPath,
        remote: "origin",
        branch: "main",
        verify: target.verify ?? [],
        deploy: target.deploy ?? [],
        deployed: target.deployed ?? [],
        timeouts: { ...DEFAULT_TIMEOUTS },
        mode: target.mode,
      },
      queue: async () => this.queue(target, observedAt),
      readPulls: (heads) =>
        Promise.all(
          heads.map((head) =>
            this.io.readPull(target.repo, head.pr).then(
              (pull): PullState => ({
                open: pull.state === "open",
                draft: pull.draft,
                headSha: pull.headSha,
                base: pull.baseRef,
              }),
              () => null,
            ),
          ),
        ),
      reviewed: (head) => this.reviews.releases(target.repo, head.pr, head.sha),
      newAttemptId: this.newId,
      now: this.now,
    };
  }

  private recordPass(targetId: string, action: string, detail: string | null) {
    const now = this.now();
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO release_passes(target_id, at, action, detail) VALUES(?, ?, ?, ?)
           ON CONFLICT(target_id) DO UPDATE SET at = excluded.at, action = excluded.action,
             detail = excluded.detail`,
        )
        .run(targetId, now, action, detail);
      const newest = this.db
        .prepare<[string], { action: string; detail: string | null }>(
          "SELECT action, detail FROM release_pass_log WHERE target_id = ? ORDER BY id DESC LIMIT 1",
        )
        .get(targetId);
      if (newest?.action === action && newest.detail === detail) return;
      this.db
        .prepare("INSERT INTO release_pass_log(target_id, at, action, detail) VALUES(?, ?, ?, ?)")
        .run(targetId, now, action, detail);
      this.db
        .prepare(
          `DELETE FROM release_pass_log WHERE target_id = ? AND id NOT IN
             (SELECT id FROM release_pass_log WHERE target_id = ? ORDER BY id DESC LIMIT ${PASS_LOG})`,
        )
        .run(targetId, targetId);
    })();
  }

  private async report() {
    const runs = this.store.unreported();
    if (runs.length === 0) return;
    const language = await this.io.language();
    for (const run of runs) {
      const target = this.targets().find((t) => t.id === run.targetId);
      if (!target) continue;
      if (run.mode === "live") {
        this.db.transaction(() => this.tellAuthors(target, run, language))();
      }
      this.store.markReported(run);
    }
  }

  private tellAuthors(target: Target, run: RunRow, language: CardLanguage) {
    const merged = run.heads.filter((head) => head.merge === "merged");
    const conflicts = run.heads.filter((head) => head.merge === "conflict");
    const reason = run.detail ?? run.outcome ?? "";
    const tail = run.tail === null || run.tail === "" ? null : run.tail.slice(-MESSAGE_TAIL);
    const messages: {
      head: RunRow["heads"][number];
      kind: string;
      text: string;
    }[] = [];
    const failed = (head: RunRow["heads"][number], why: string, log: string | null) =>
      messages.push({
        head,
        kind: "failed",
        text: strings.releaseFailed(language, ref(target.repo, head.pr, head.sha), why, log),
      });
    const conflict = strings.conflictReason(language);
    switch (run.outcome) {
      case "released":
        for (const head of merged) {
          messages.push({
            head,
            kind: "released",
            text: strings.released(
              language,
              ref(target.repo, head.pr, head.sha),
              run.candidateSha ?? "",
            ),
          });
        }
        for (const head of conflicts) failed(head, conflict, null);
        break;
      case "red":
        if (merged.length > 1) break;
        for (const head of merged) failed(head, reason, tail);
        break;
      case "conflict_only":
        for (const head of conflicts) failed(head, conflict, null);
        break;
      case "reverted":
        for (const head of merged) failed(head, reason, tail);
        break;
      case "stopped_unknown":
        for (const head of merged.length > 0 ? merged : run.heads) {
          messages.push({
            head,
            kind: "stopped",
            text: strings.releaseStopped(
              language,
              ref(target.repo, head.pr, head.sha),
              reason,
              this.io.incidents?.handles(target) ?? false,
            ),
          });
        }
        break;
      default:
        break;
    }
    const now = this.now();
    for (const { head, kind, text } of messages) {
      const address = this.db
        .prepare<[string, number], { server_id: string | null; thread_id: string | null }>(
          `SELECT delivery_server_id AS server_id, delivery_thread_id AS thread_id
           FROM pr_links WHERE repo = ? AND number = ?`,
        )
        .get(target.repo, head.pr);
      if (!address?.server_id || !address.thread_id) continue;
      this.db
        .prepare(
          `INSERT OR IGNORE INTO release_messages(message_id, attempt_id, server_id, thread_id, repo,
             pr, head_sha, kind, text, state, next_at, created_at, updated_at)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .run(
          `${run.targetId}:${run.attemptId}:${head.pr}`,
          run.attemptId,
          address.server_id,
          address.thread_id,
          target.repo,
          head.pr,
          head.sha,
          kind,
          text,
          now,
          now,
          now,
        );
    }
  }

  private async bindHelpers() {
    const stale = this.db
      .prepare<[number], { repo: string; pr: number; head_sha: string }>(
        "SELECT repo, pr, head_sha FROM release_helpers WHERE thread_id IS NULL AND created_at <= ?",
      )
      .all(this.now() - HELPER_LOOKUP_AFTER_MS);
    for (const helper of stale) await this.settleHelper(helper.repo, helper.pr, helper.head_sha);
  }

  private async settleHelper(repo: string, pr: number, head: string) {
    let found: string | null;
    try {
      found = await this.io.findHelper(repo, pr, head);
    } catch (error) {
      this.io.warn(`helper lookup ${repo}#${pr}: ${String(error).slice(0, 300)}`);
      return;
    }
    if (found === null) {
      this.db
        .prepare(
          "DELETE FROM release_helpers WHERE repo = ? AND pr = ? AND head_sha = ? AND thread_id IS NULL",
        )
        .run(repo, pr, head);
      return;
    }
    this.bindHelper(repo, pr, head, found);
  }

  private bindHelper(repo: string, pr: number, head: string, thread: string) {
    this.db
      .prepare(
        "UPDATE release_helpers SET thread_id = ? WHERE repo = ? AND pr = ? AND head_sha = ?",
      )
      .run(thread, repo, pr, head);
  }

  private async cleanup(admitted: () => boolean) {
    for (const run of this.store.uncleaned()) {
      if (!admitted()) return;
      const target = this.targets().find((t) => t.id === run.targetId);
      if (!target) continue;
      try {
        await this.io.host.releaseCleanup({
          targetId: run.targetId,
          attemptId: run.attemptId,
          repoPath: target.repoPath,
        });
        this.store.markCleaned(run);
      } catch (error) {
        this.io.warn(`release cleanup ${run.attemptId}: ${String(error).slice(0, 300)}`);
      }
    }
  }

  private current(target: Target, pr: number, head: string): LatestReview | undefined {
    return this.db
      .prepare<[string, number, string], LatestReview>(
        `${latestReviews} AND p.number = ? AND p.head_sha = ?`,
      )
      .get(target.repo, pr, head);
  }

  async act(action: ReleaseAction, actor: Actor = PANEL): Promise<ActResult> {
    const target = this.targets().find((t) => t.id === action.targetId);
    if (!target || (actor.kind !== "panel" && actor.repo !== target.repo))
      return refuse("unknown_target");
    // The journal line commits with the change it records, so neither exists without the other.
    const record = (result: ActResult) => {
      this.store.journal(
        target.id,
        actorName(actor),
        action.action === "retry_review" ? `retry_review #${action.pr}` : action.action,
        result.refusal ?? "done",
        this.now(),
      );
      return result;
    };
    const result =
      action.action === "retry_run" && actor.kind === "panel"
        ? await this.retryRun(target, action.attemptId, record)
        : this.db.transaction(() => record(this.dispatch(target, action, actor)))();
    return this.changed(result);
  }

  private dispatch(target: Target, action: ReleaseAction, actor: Actor): ActResult {
    // An incident task's run can end while its command waits for the host; it is read again here.
    if (actor.kind === "incident" && this.io.incidents?.live(actor) !== true)
      return refuse("not_this_incident");
    const landings = target.landing === "github" ? this.landings : null;
    const agent = actor.kind !== "panel";
    switch (action.action) {
      case "stop":
        if (actor.kind === "incident") return refuse("not_allowed");
        if (landings !== null) return { ...done, ...landings.act(target, "stop", actor) };
        if (!this.store.holds(target.id).some((h) => h.cause === "person"))
          this.store.addHold(target.id, "person", null, actorName(actor), this.now());
        return done;
      case "continue": {
        if (landings !== null) {
          const { refusal, reply } = landings.act(target, "continue", actor);
          return { ok: refusal === null, refusal, reply };
        }
        if (actor.kind !== "incident") {
          this.store.liftHolds(target.id, HOLD_CAUSES);
          return done;
        }
        const generation = holdGeneration(actor.stopKey);
        if (generation !== null && this.store.liftHolds(target.id, ["plugin"], generation) === 1)
          return done;
        return refuse(
          this.store.holds(target.id).some((h) => h.cause !== "plugin")
            ? "held_by_person"
            : "not_this_incident",
        );
      }
      case "retry": {
        if (landings === null) return refuse("not_allowed");
        const { refusal, reply } = landings.act(target, "retry", actor);
        return { ok: refusal === null, refusal, reply };
      }
      case "retry_run":
        return refuse("not_allowed");
      case "retry_review": {
        if (agent) return refuse("not_allowed");
        if (!this.current(target, action.pr, action.head)) return refuse("not_current");
        return this.reviews.retry(target.repo, action.pr, action.head)
          ? done
          : refuse("not_allowed");
      }
    }
  }

  private changed(result: ActResult): ActResult {
    if (result.ok) this.io.changed();
    return result;
  }

  private async retryRun(
    target: Target,
    attemptId: string,
    record: (result: ActResult) => ActResult,
  ): Promise<ActResult> {
    const last = this.store.lastFinished(target.id);
    if (
      !last ||
      last.attemptId !== attemptId ||
      last.retriedAt !== null ||
      last.outcome === "released" ||
      last.outcome === "reverted" ||
      this.store.liveRun(target.id) !== null
    ) {
      return record(refuse("not_allowed"));
    }
    if (last.outcome === "stopped_unknown") {
      let main: string | null;
      try {
        main = (
          await this.io.host.releaseReadRemote({
            repoPath: target.repoPath,
            remote: "origin",
            branch: "main",
          })
        ).sha;
      } catch {
        return record(refuse("failed"));
      }
      if (main !== last.baseSha) return record(refuse("main_moved"));
    }
    return this.db.transaction(() => {
      if (!this.store.retryRun(target.id, attemptId, this.now()))
        return record(refuse("not_allowed"));
      if (last.outcome === "stopped_unknown") this.store.liftHolds(target.id, ["plugin"]);
      return record(done);
    })();
  }

  // Findings whose author cannot be reached or stays silent go to a helper task, one per head,
  // with nobody asked first.
  private async startHelpers(admitted: () => boolean) {
    for (const target of this.targets()) {
      if (target.mode !== "live" || this.problem(target) !== null) continue;
      for (const row of this.db
        .prepare<[string], LatestReview>(`${latestReviews} ORDER BY p.number`)
        .all(target.repo)) {
        if (!admitted()) return;
        if (needsHelper(row)) await this.helper(target, row);
      }
    }
  }

  private async helper(target: Target, row: LatestReview) {
    const inserted = this.db
      .prepare(
        "INSERT OR IGNORE INTO release_helpers(repo, pr, head_sha, created_at) VALUES(?, ?, ?, ?)",
      )
      .run(target.repo, row.pr, row.head_sha, this.now()).changes;
    if (inserted !== 1) return;
    try {
      const thread = await this.io.spawnHelper(target, {
        repo: target.repo,
        pr: row.pr,
        head: row.head_sha,
        findings: row.blockers_json,
      });
      this.bindHelper(target.repo, row.pr, row.head_sha, thread);
    } catch (error) {
      // The task may exist even though its start failed; `bindHelpers` looks it up later.
      this.io.warn(`helper spawn ${target.repo}#${row.pr}: ${String(error).slice(0, 300)}`);
    }
  }

  // The one release target of a coworker's repository, or null when there is none or several, or
  // when its id still holds another repository's history.
  private agentTarget(repo: string) {
    const [target, ...more] = this.targets().filter((t) => t.repo === repo);
    return target === undefined || more.length > 0 || this.refusal(target.id) === "repo_changed"
      ? null
      : target;
  }

  // What happened to releases of `repo` in the last `days` days.
  agentOutcomes(repo: string, days: number) {
    const target = this.agentTarget(repo);
    const to = this.now();
    return target === null ? null : releaseOutcomes(this.db, target, to - days * 86_400_000, to);
  }

  // The one target of `repo` as an agent sees it: the panel's view with the first queue rows and
  // the agent's own Retry, the holds by cause, the agent retries used and the last commands.
  agentStatus(repo: string) {
    const target = this.agentTarget(repo);
    if (target === null) return null;
    const iso = (at: number) => new Date(at).toISOString();
    const view = this.targetView(target);
    const retry =
      target.landing === "github" ? (this.landings?.agentRetryable(target) ?? null) : null;
    return {
      ...view,
      queue: view.queue.slice(0, AGENT_STATUS_ROWS),
      queueMore: Math.max(0, view.queue.length - AGENT_STATUS_ROWS),
      run: view.run && {
        ...view.run,
        prs: view.run.prs.slice(0, AGENT_STATUS_ROWS),
        prsMore: Math.max(0, view.run.prs.length - AGENT_STATUS_ROWS),
      },
      canRetryLanding: retry !== null && !retry.used,
      retryNote: retry?.used ? landingStrings.agentRetryUsed(retry.attempt.commit) : null,
      holds: this.store.holds(target.id).map((hold) => ({ ...hold, since: iso(hold.since) })),
      agentRetries: this.store
        .agentRetries(target.id, AGENT_STATUS_ROWS)
        .map((row) => ({ ...row, at: iso(row.at) })),
      recentActs: this.store
        .acts(target.id, AGENT_STATUS_ROWS)
        .map((row) => ({ ...row, at: iso(row.at) })),
    };
  }

  view(control: boolean): { control: boolean; targets: ReleaseTargetView[] } {
    return { control, targets: this.targets().map((target) => this.targetView(target)) };
  }

  private targetView(target: Target): ReleaseTargetView {
    const live = this.store.liveRun(target.id);
    const last = this.store.lastFinished(target.id);
    const pass = this.db
      .prepare<[string], { at: number; action: string; detail: string | null }>(
        "SELECT at, action, detail FROM release_passes WHERE target_id = ?",
      )
      .get(target.id);
    const held = this.store.isHeld(target.id);
    const landings = target.landing === "github" ? this.landings : null;
    return {
      id: target.id,
      repo: target.repo,
      mode: target.mode,
      landing: target.landing,
      problem: this.problem(target),
      held,
      holdReason: this.store.hold(target.id)?.reason ?? null,
      queue: this.db
        .prepare<[string], LatestReview>(`${latestReviews} ORDER BY p.number`)
        .all(target.repo)
        .map((row) => {
          const review = reviewState(row, this.reviews.releases(target.repo, row.pr, row.head_sha));
          return {
            pr: row.pr,
            head: row.head_sha,
            review,
            attention: row.owner_attention,
            helperThreadId: row.helper_thread,
            canRetry: review === "failed",
            families:
              row.attempt_id === null
                ? null
                : this.reviews.progress(target.repo, row.pr, row.head_sha),
          };
        }),
      run: live && {
        attemptId: live.attemptId,
        step: live.step,
        stepStartedAt: live.stepStartedAt,
        prs: live.heads.map((head) => head.pr),
      },
      lastRun: last && {
        attemptId: last.attemptId,
        outcome: last.outcome,
        detail: last.detail,
        finishedAt: last.updatedAt,
        canRetry:
          live === null &&
          last.retriedAt === null &&
          last.outcome !== "released" &&
          last.outcome !== "reverted",
      },
      publishedSha: this.store.lastReleased(target.id)?.candidateSha ?? null,
      waiting: joined(
        landings !== null && pass?.action !== "problem"
          ? landings.status(target)
          : pass
            ? strings.waitingReason(pass.action, pass.detail)
            : null,
        this.io.incidents?.note(target) ?? null,
      ),
      canRetryLanding: landings?.canRetry(target) ?? false,
      lastPassAt: pass?.at ?? null,
    };
  }
}
