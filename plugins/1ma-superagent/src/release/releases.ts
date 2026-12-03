import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { strings, type CardLanguage } from "../../strings.js";
import type { PullRequest } from "../github/reader.js";
import type { Target } from "./contract.js";
import type {
  ActionRefusal,
  ReleaseAction,
  ReleaseTargetView,
  REVIEW_STATES,
} from "./panel-contract.js";
import { ready } from "./reviews.js";
import {
  DEFAULT_TIMEOUTS,
  advanceRun,
  type PullState,
  type QueuedHead,
  type ReleaseDeps,
  type ReleaseHost,
} from "./run.js";
import { ReleaseStore, type RunRow } from "./store.js";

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
  notify(title: string, body: string): Promise<boolean>;
  language(): Promise<CardLanguage>;
  spawnHelper(target: Target, request: HelperRequest): Promise<string>;
  findHelper(repo: string, pr: number, head: string): Promise<string | null>;
  warn(message: string): void;
  changed(): void;
}

interface LatestReview {
  pr: number;
  head_sha: string;
  attempt_id: string;
  state: string;
  blockers_json: string;
  owner_needed: number;
  owner_attention: string | null;
  approved: number;
  helper_thread: string | null;
  helper: number;
}

type ActResult = { ok: boolean; refusal: ActionRefusal | null };
const done: ActResult = { ok: true, refusal: null };
const refuse = (refusal: ActionRefusal): ActResult => ({ ok: false, refusal });

const latestReviews = `
  SELECT p.number AS pr, p.head_sha, r.attempt_id, r.state, r.blockers_json, r.owner_needed,
    r.owner_attention,
    EXISTS (SELECT 1 FROM release_approvals a
      WHERE a.repo = p.repo AND a.pr = p.number AND a.head_sha = p.head_sha) AS approved,
    h.thread_id AS helper_thread, h.repo IS NOT NULL AS helper
  FROM pr_links p
  LEFT JOIN release_reviews r ON r.repo = p.repo AND r.pr = p.number AND r.head_sha = p.head_sha
    AND r.attempt = (SELECT MAX(x.attempt) FROM release_reviews x
      WHERE x.repo = p.repo AND x.pr = p.number AND x.head_sha = p.head_sha)
  LEFT JOIN release_helpers h ON h.repo = p.repo AND h.pr = p.number AND h.head_sha = p.head_sha
  WHERE p.repo = ? AND ${ready}`;

export function targetProblem(target: Target): string | null {
  if (!TARGET_ID.test(target.id)) return strings.targetIdProblem;
  if (!target.verify) return strings.targetCommandsProblem("verify");
  if (target.mode === "live" && (!target.deploy || !target.deployed)) {
    return strings.targetCommandsProblem("deploy, deployed");
  }
  return null;
}

function reviewState(row: LatestReview): (typeof REVIEW_STATES)[number] {
  if (row.attempt_id === null) return "none";
  if (row.state === "failed") return "failed";
  if (row.state !== "done") return "reviewing";
  if (row.blockers_json !== "[]") return "blockers";
  if (row.owner_needed === 1) return row.approved === 1 ? "approved" : "owner_needed";
  return "accepted";
}

function ref(repo: string, pr: number, head: string) {
  return `${repo}#${pr} ${head.slice(0, 10)}`;
}

export class Releases {
  readonly store: ReleaseStore;
  private undelivered = false;

  constructor(
    private readonly db: Database.Database,
    private readonly targets: () => Target[],
    private readonly io: ReleaseIO,
    private readonly reviews: { retry(repo: string, pr: number, head: string): boolean },
    private readonly now: () => number = Date.now,
    private readonly newId: () => string = randomUUID,
  ) {
    this.store = new ReleaseStore(db);
  }

  queue(target: Target, observedAt: number): QueuedHead[] {
    return this.db
      .prepare<[string, number, string], QueuedHead>(
        `SELECT p.number AS pr, p.head_sha AS sha FROM pr_links p
         JOIN release_reviews r ON r.repo = p.repo AND r.pr = p.number AND r.head_sha = p.head_sha
         WHERE p.repo = ? AND p.observed_at = ? AND p.link_confirmed_at IS NOT NULL AND ${ready}
           AND r.attempt = (SELECT MAX(x.attempt) FROM release_reviews x
             WHERE x.repo = r.repo AND x.pr = r.pr AND x.head_sha = r.head_sha)
           AND r.state = 'done' AND r.blockers_json = '[]'
           AND (r.owner_needed = 0 OR EXISTS (SELECT 1 FROM release_approvals a
             WHERE a.repo = p.repo AND a.pr = p.number AND a.head_sha = p.head_sha))
           AND NOT EXISTS (SELECT 1 FROM release_runs run, json_each(run.heads_json) j
             WHERE run.target_id = ? AND run.outcome IN ('released', 'reverted')
               AND json_extract(j.value, '$.pr') = p.number
               AND json_extract(j.value, '$.sha') = p.head_sha
               AND json_extract(j.value, '$.merge') = 'merged')
         ORDER BY p.number`,
      )
      .all(target.repo, observedAt, target.id);
  }

  async pass(observedAt: number, admitted: () => boolean): Promise<void> {
    try {
      for (const target of this.targets()) {
        if (!admitted()) return;
        await this.advance(target, observedAt);
      }
      if (!admitted()) return;
      await this.report();
      await this.askOwner();
      await this.bindHelpers();
      await this.cleanup(admitted);
    } finally {
      this.io.changed();
    }
  }

  private async advance(target: Target, observedAt: number) {
    const problem = targetProblem(target);
    if (problem !== null) {
      this.recordPass(target.id, "problem", problem);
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
        repoPath: target.macRepoPath,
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
      newAttemptId: this.newId,
      now: this.now,
    };
  }

  private recordPass(targetId: string, action: string, detail: string | null) {
    this.db
      .prepare(
        `INSERT INTO release_passes(target_id, at, action, detail) VALUES(?, ?, ?, ?)
         ON CONFLICT(target_id) DO UPDATE SET at = excluded.at, action = excluded.action,
           detail = excluded.detail`,
      )
      .run(targetId, this.now(), action, detail);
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
        const notice = this.runNotice(target, run, language);
        if (notice && !(await this.notice(`run:${run.targetId}:${run.attemptId}`, ...notice))) {
          continue;
        }
      }
      this.store.markReported(run);
    }
  }

  private tellAuthors(target: Target, run: RunRow, language: CardLanguage) {
    const merged = run.heads.filter((head) => head.merge === "merged");
    const conflicts = run.heads.filter((head) => head.merge === "conflict");
    const reason = run.detail ?? run.outcome ?? "";
    const tail = run.tail === null || run.tail === "" ? null : run.tail.slice(-MESSAGE_TAIL);
    const messages: { head: RunRow["heads"][number]; kind: string; text: string }[] = [];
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
            text: strings.releaseStopped(language, ref(target.repo, head.pr, head.sha), reason),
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

  private runNotice(target: Target, run: RunRow, language: CardLanguage): [string, string] | null {
    const prs = run.heads.map((head) => `#${head.pr}`).join(", ");
    switch (run.outcome) {
      case "released":
        return [
          strings.noticeReleased(language, target.repo),
          `${prs} → ${(run.candidateSha ?? "").slice(0, 12)}`,
        ];
      case "red":
        if (run.heads.filter((head) => head.merge === "merged").length > 1) return null;
        return [
          strings.noticeFailed(language, target.repo),
          `${prs}: ${run.detail ?? run.outcome}`,
        ];
      case "conflict_only":
      case "reverted":
      case "unverified":
        return [
          strings.noticeFailed(language, target.repo),
          `${prs}: ${run.detail ?? run.outcome}`,
        ];
      case "stopped_unknown":
        return [strings.noticeDecision(language, target.repo), `${prs}: ${run.detail ?? ""}`];
      default:
        return null;
    }
  }

  private async askOwner() {
    let language: CardLanguage | undefined;
    for (const target of this.targets()) {
      if (target.mode !== "live") continue;
      for (const row of this.db.prepare<[string], LatestReview>(latestReviews).all(target.repo)) {
        const reason =
          row.owner_attention ?? (reviewState(row) === "owner_needed" ? "owner_needed" : null);
        if (reason === null || row.attempt_id === null) continue;
        language ??= await this.io.language();
        await this.notice(
          `review:${target.repo}#${row.pr}@${row.head_sha}:${row.attempt_id}:${reason}`,
          strings.noticeDecision(language, target.repo),
          strings.noticeAttention(language, ref(target.repo, row.pr, row.head_sha), reason),
        );
      }
    }
  }

  private async notice(key: string, title: string, body: string): Promise<boolean> {
    if (this.db.prepare("SELECT 1 FROM release_notices WHERE key = ?").get(key)) return true;
    let delivered: boolean;
    try {
      delivered = await this.io.notify(title, body);
    } catch (error) {
      this.io.warn(`release notification failed: ${String(error).slice(0, 300)}`);
      return false;
    }
    this.db
      .prepare("INSERT OR IGNORE INTO release_notices(key, sent_at) VALUES(?, ?)")
      .run(key, this.now());
    if (!delivered && !this.undelivered) {
      this.undelivered = true;
      this.io.warn("release notification reached no device or open client");
    }
    return true;
  }

  private async bindHelpers() {
    const stale = this.db
      .prepare<[number], { repo: string; pr: number; head_sha: string }>(
        "SELECT repo, pr, head_sha FROM release_helpers WHERE thread_id IS NULL AND created_at <= ?",
      )
      .all(this.now() - HELPER_LOOKUP_AFTER_MS);
    for (const helper of stale) await this.settleHelper(helper.repo, helper.pr, helper.head_sha);
  }

  private async settleHelper(repo: string, pr: number, head: string): Promise<boolean> {
    let found: string | null;
    try {
      found = await this.io.findHelper(repo, pr, head);
    } catch (error) {
      this.io.warn(`helper lookup ${repo}#${pr}: ${String(error).slice(0, 300)}`);
      return false;
    }
    if (found === null) {
      this.db
        .prepare(
          "DELETE FROM release_helpers WHERE repo = ? AND pr = ? AND head_sha = ? AND thread_id IS NULL",
        )
        .run(repo, pr, head);
      return false;
    }
    this.bindHelper(repo, pr, head, found);
    return true;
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
          repoPath: target.macRepoPath,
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

  async act(action: ReleaseAction): Promise<ActResult> {
    const target = this.targets().find((t) => t.id === action.targetId);
    if (!target) return refuse("unknown_target");
    switch (action.action) {
      case "stop":
        this.store.setHold(target.id, true, null, this.now());
        return this.changed(done);
      case "continue":
        this.store.setHold(target.id, false, null, this.now());
        return this.changed(done);
      case "retry_run":
        return this.changed(await this.retryRun(target, action.attemptId));
      case "retry_review": {
        if (!this.current(target, action.pr, action.head)) return refuse("not_current");
        return this.changed(
          this.reviews.retry(target.repo, action.pr, action.head) ? done : refuse("not_allowed"),
        );
      }
      case "approve": {
        const row = this.current(target, action.pr, action.head);
        if (!row) return refuse("not_current");
        if (row.state !== "done" || row.owner_needed !== 1) return refuse("not_allowed");
        this.db
          .prepare("INSERT OR IGNORE INTO release_approvals VALUES(?, ?, ?, ?)")
          .run(target.repo, action.pr, action.head, this.now());
        return this.changed(done);
      }
      case "helper":
        return this.changed(await this.helper(target, action.pr, action.head));
    }
  }

  private changed(result: ActResult): ActResult {
    if (result.ok) this.io.changed();
    return result;
  }

  private async retryRun(target: Target, attemptId: string): Promise<ActResult> {
    const last = this.store.lastFinished(target.id);
    if (
      !last ||
      last.attemptId !== attemptId ||
      last.retriedAt !== null ||
      last.outcome === "released" ||
      last.outcome === "reverted" ||
      this.store.liveRun(target.id) !== null
    ) {
      return refuse("not_allowed");
    }
    if (last.outcome === "stopped_unknown") {
      let main: string | null;
      try {
        main = (
          await this.io.host.releaseReadRemote({
            repoPath: target.macRepoPath,
            remote: "origin",
            branch: "main",
          })
        ).sha;
      } catch {
        return refuse("failed");
      }
      if (main !== last.baseSha) return refuse("main_moved");
    }
    const retried = this.db.transaction(() => {
      if (!this.store.retryRun(target.id, attemptId, this.now())) return false;
      if (last.outcome === "stopped_unknown")
        this.store.setHold(target.id, false, null, this.now());
      return true;
    })();
    return retried ? done : refuse("not_allowed");
  }

  private async helper(target: Target, pr: number, head: string): Promise<ActResult> {
    const row = this.current(target, pr, head);
    if (!row) return refuse("not_current");
    if (
      row.state !== "done" ||
      row.blockers_json === "[]" ||
      row.owner_attention === null ||
      !NEEDS_HELP.includes(row.owner_attention)
    ) {
      return refuse("not_allowed");
    }
    const inserted = this.db
      .prepare(
        "INSERT OR IGNORE INTO release_helpers(repo, pr, head_sha, created_at) VALUES(?, ?, ?, ?)",
      )
      .run(target.repo, pr, head, this.now()).changes;
    if (inserted !== 1) return refuse("helper_exists");
    try {
      const thread = await this.io.spawnHelper(target, {
        repo: target.repo,
        pr,
        head,
        findings: row.blockers_json,
      });
      this.bindHelper(target.repo, pr, head, thread);
      return done;
    } catch (error) {
      this.io.warn(`helper spawn ${target.repo}#${pr}: ${String(error).slice(0, 300)}`);
      return (await this.settleHelper(target.repo, pr, head)) ? done : refuse("failed");
    }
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
    return {
      id: target.id,
      repo: target.repo,
      mode: target.mode,
      problem: targetProblem(target),
      held,
      holdReason: held ? this.store.holdReason(target.id) : null,
      queue: this.db
        .prepare<[string], LatestReview>(`${latestReviews} ORDER BY p.number`)
        .all(target.repo)
        .map((row) => {
          const review = reviewState(row);
          return {
            pr: row.pr,
            head: row.head_sha,
            review,
            attention: row.owner_attention,
            helperThreadId: row.helper_thread,
            canRetry: review === "failed",
            canApprove: review === "owner_needed",
            canHelp:
              review === "blockers" &&
              row.helper === 0 &&
              NEEDS_HELP.includes(row.owner_attention ?? ""),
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
      waiting: pass ? strings.waitingReason(pass.action, pass.detail) : null,
      lastPassAt: pass?.at ?? null,
    };
  }
}
