import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { strings, type CardLanguage } from "../../strings.js";
import type { ServerId } from "../observation.js";
import type { Target, Verdict } from "./contract.js";
import {
  familyOf,
  providerFamily,
  reviewerFamilies,
  storedFamilies,
  type Family,
} from "./families.js";
import { exactModels, type ModelResolver } from "./model-names.js";
import { LANDING_MESSAGE_KINDS } from "./store.js";

const MINUTE = 60000;
export function usageLimit(text: string) {
  return /\b(rate[-_ ]limit(?:ed|ing| exceeded)?|usage[-_ ]limit|insufficient_quota|quota (?:has been )?exceeded|exceeded your current quota|usage_limit_reached)\b/i.test(
    text,
  );
}
export function missingThread(error: unknown) {
  return (
    (typeof error === "object" &&
      error !== null &&
      (("status" in error && error.status === 404) ||
        ("statusCode" in error && error.statusCode === 404))) ||
    /\bthread(?:[_ -]not[_ -]found| does not exist)\b/i.test(String(error))
  );
}
export interface Review {
  attempt_id: string;
  target_id: string;
  repo: string;
  pr: number;
  head_sha: string;
  attempt: number;
  model_index: number;
  model_key: string | null;
  repo_path: string;
  thread_id: string | null;
  state: string;
  blockers_json: string;
  reasoning: string | null;
  trailer_families: string;
  dispute_text: string | null;
  dispute_attempt_id: string | null;
  retries: number;
  owner_attention: string | null;
  updated_at: number;
}
export interface Address {
  server_id: ServerId;
  thread_id: string;
}
export const RUN_MESSAGE_KINDS = ["released", "failed", "stopped"] as const;
const DIRECT_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  ...RUN_MESSAGE_KINDS,
  ...LANDING_MESSAGE_KINDS,
]);
interface Message extends Address {
  message_id: string;
  attempt_id: string;
  kind: string;
  text: string;
  state: string;
  attempts: number;
}
export interface ReviewModel {
  providerId: string;
  model: string;
  reasoningLevel: "high";
}
export interface ReviewIO {
  warn(message: string): void;
  prepare(row: Review): Promise<{ path: string; families: Family[] }>;
  spawn(row: Review, target: Target, path: string, model: ReviewModel): Promise<string>;
  find(attemptId: string): Promise<string | null>;
  // Every turn the task was sent, as bb stored it; null when the task cannot be read.
  ranAs(thread: string): Promise<{
    providerId: string;
    turns: readonly { model: string; reasoningLevel: string }[];
  } | null>;
  resume(thread: string, row: Review): Promise<void>;
  clean(row: Review): Promise<void>;
  language(): Promise<CardLanguage>;
  send(message: Message, row: Review | null): Promise<"sent" | "queued" | "relayed">;
}
function reviewerFamily(row: Review): Family | undefined {
  const [providerId, model] = JSON.parse(row.model_key ?? "[]") as string[];
  return providerId === undefined || model === undefined ? undefined : familyOf(providerId, model);
}
export const ready = `pr_state='open' AND draft=0 AND base_ref='main' AND link_kind='claim' AND conflict_chat IS NULL AND delivery_server_id IS NOT NULL AND delivery_thread_id IS NOT NULL`;
export interface ReviewProgress {
  readonly required: number;
  readonly passed: number;
  readonly configured: number;
  readonly limitedUntil: number | null;
}

export class Reviews {
  constructor(
    private db: Database.Database,
    private targets: () => Target[],
    private io: ReviewIO,
    private now: () => number = Date.now,
    private models: ModelResolver = exactModels,
  ) {}
  private current(row: Review) {
    if (!this.targets().some((t) => t.id === row.target_id && t.repo === row.repo)) return;
    return this.db
      .prepare<[string, number, string], Address>(
        `SELECT delivery_thread_id AS thread_id,delivery_server_id AS server_id FROM pr_links WHERE repo=? AND number=? AND head_sha=? AND ${ready}`,
      )
      .get(row.repo, row.pr, row.head_sha);
  }
  private latest(repo: string, pr: number, head: string) {
    return this.db
      .prepare<[string, number, string], Review>(
        "SELECT * FROM release_reviews WHERE repo=? AND pr=? AND head_sha=? ORDER BY attempt DESC LIMIT 1",
      )
      .get(repo, pr, head);
  }
  private add(
    target: Target,
    repo: string,
    pr: number,
    head: string,
    prior?: Review,
    dispute?: string,
  ) {
    const now = this.now();
    this.db
      .prepare(`INSERT INTO release_reviews(attempt_id,target_id,repo,pr,head_sha,attempt,model_index,repo_path,state,created_at,updated_at,retries,dispute_attempt_id,dispute_text,blockers_json,trailer_families)
 VALUES(?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?)`)
      .run(
        randomUUID(),
        target.id,
        repo,
        pr,
        head,
        (prior?.attempt ?? 0) + 1,
        0,
        target.repoPath,
        now,
        now,
        prior?.retries ?? 0,
        dispute ? prior?.attempt_id : (prior?.dispute_attempt_id ?? null),
        dispute ?? prior?.dispute_text ?? null,
        prior?.blockers_json ?? "[]",
        prior?.trailer_families ?? "[]",
      );
  }
  // Whether the head's reviews release it: its latest review finished without blockers and, with
  // the earlier ones, meets the families its authors need.
  releases(repo: string, pr: number, head: string) {
    const row = this.latest(repo, pr, head);
    return row?.state === "done" && row.blockers_json === "[]" && this.qualifies(row);
  }
  retry(repo: string, pr: number, head: string) {
    const row = this.latest(repo, pr, head);
    const target = this.targets().find((t) => t.repo === repo && t.id === row?.target_id);
    if (!row || !target || row.state !== "failed" || !this.current(row)) return false;
    this.db.transaction(() => {
      this.add(target, repo, pr, head, row);
      this.db
        .prepare("UPDATE release_reviews SET owner_attention=NULL WHERE attempt_id=?")
        .run(row.attempt_id);
    })();
    return true;
  }
  // A turn of a running review task starts only on the model the review asked for, at high
  // reasoning. Returns the refusal, or null to let the turn go.
  admit(
    thread: string,
    execution: { providerId: string; model: string | null; reasoningLevel: string | null },
  ): string | null {
    const row = this.running(thread);
    if (row === undefined) return null;
    const [providerId, model] = JSON.parse(row.model_key ?? "[]") as string[];
    return execution.reasoningLevel === "high" &&
      JSON.stringify([execution.providerId, execution.model]) === row.model_key
      ? null
      : strings.reviewRunsOnlyAs(providerId ?? "?", model ?? "?");
  }
  // A turn sent at once skips the dispatch hook; bb still reports it once dispatched. A turn on
  // another model or below high fails the running review, so no verdict of it counts.
  dispatched(thread: string, execution: { model: string; reasoningLevel: string }) {
    const row = this.running(thread);
    if (row === undefined) return;
    const [, model] = JSON.parse(row.model_key ?? "[]") as string[];
    if (execution.reasoningLevel !== "high" || execution.model !== model)
      this.fail(row, strings.reviewTurnOffModel(execution.model, execution.reasoningLevel));
  }
  running(thread: string) {
    return this.db
      .prepare<[string], Review>(
        "SELECT * FROM release_reviews WHERE thread_id=? AND state='running'",
      )
      .get(thread);
  }
  matches(thread: string, attempt: string) {
    const row = this.running(thread);
    return row?.attempt_id === attempt && !!this.current(row);
  }
  // A ticket written by an author on another server, read back from its task's metadata.
  openTicket(attemptId: string, thread: string, server: ServerId) {
    const row = this.db
      .prepare<[string], Review>(
        "SELECT * FROM release_reviews WHERE attempt_id=? AND state='done' AND blockers_json<>'[]' AND dispute_text IS NULL",
      )
      .get(attemptId);
    return row && this.author(row, thread, server) ? row : null;
  }
  canReply(thread: string, server: ServerId) {
    return this.db
      .prepare<[string, string], Review>(
        `SELECT r.* FROM pr_links p JOIN release_reviews r ON p.repo=r.repo AND p.number=r.pr AND p.head_sha=r.head_sha WHERE p.delivery_server_id=? AND p.delivery_thread_id=? AND r.state='done' AND r.blockers_json<>'[]' AND r.dispute_text IS NULL`,
      )
      .all(server, thread)
      .some((row) => this.author(row, thread, server));
  }
  private author(row: Review, thread: string, server: ServerId) {
    const address = this.current(row);
    return (
      address?.thread_id === thread &&
      address.server_id === server &&
      this.latest(row.repo, row.pr, row.head_sha)?.attempt_id === row.attempt_id
    );
  }
  dispute(
    repo: string,
    pr: number,
    thread: string,
    server: ServerId,
    text: string,
    id?: string,
    head?: string,
  ) {
    const target = this.targets().find((t) => t.repo === repo);
    const row = this.db
      .prepare<[string, number], Review>(
        "SELECT r.* FROM release_reviews r JOIN pr_links p ON p.repo=r.repo AND p.number=r.pr AND p.head_sha=r.head_sha WHERE r.repo=? AND pr=? ORDER BY attempt DESC LIMIT 1",
      )
      .get(repo, pr);
    if (
      !target ||
      !row ||
      (head !== undefined && row.head_sha !== head) ||
      row.state !== "done" ||
      row.blockers_json === "[]" ||
      row.dispute_text !== null ||
      (id !== undefined && row.attempt_id !== id) ||
      !this.author(row, thread, server)
    )
      return false;
    this.db.transaction(() => {
      this.add(target, repo, pr, row.head_sha, row, text);
      const child = this.latest(repo, pr, row.head_sha);
      this.db
        .prepare(
          "UPDATE release_reviews SET dispute_text=?,dispute_attempt_id=?,owner_attention=NULL WHERE attempt_id=?",
        )
        .run(text, child?.attempt_id, row.attempt_id);
    })();
    return true;
  }
  private fail(row: Review, error: string) {
    const target = this.targets().find((t) => t.repo === row.repo && t.id === row.target_id);
    const quota = usageLimit(error);
    this.db.transaction(() => {
      // A review whose pull request left the ready state is not the review's failure: it stays
      // failed without the owner's attention, and the pass starts it again once the PR is ready.
      const current = this.current(row) !== undefined;
      const changed = this.db
        .prepare(
          "UPDATE release_reviews SET state='failed',updated_at=?,owner_attention=? WHERE attempt_id=? AND state IN ('running','spawning')",
        )
        .run(
          this.now(),
          quota || row.retries === 0 || !current ? null : "review_failed",
          row.attempt_id,
        );
      if (!changed.changes) return;
      if (quota && row.model_key)
        this.db
          .prepare("INSERT OR REPLACE INTO release_model_limits VALUES(?,?)")
          .run(row.model_key, this.now() + 60 * MINUTE);
      if (target && current && (quota || row.retries === 0))
        this.add(target, row.repo, row.pr, row.head_sha, {
          ...row,
          retries: row.retries + (quota ? 0 : 1),
        });
    })();
  }
  failed(thread: string, error: string) {
    const row = this.running(thread);
    if (row) this.fail(row, error);
  }
  async verdict(thread: string, result: Verdict) {
    const language = await this.io.language();
    const row = this.running(thread);
    if (!row) return false;
    const address = this.current(row);
    if (!address) return false;
    // Read from the turns bb stored, not from an event the plugin may have missed while reloading.
    const ran = await this.io.ranAs(thread);
    if (
      !ran?.turns.length ||
      ran.turns.some(
        (turn) =>
          turn.reasoningLevel !== "high" ||
          JSON.stringify([ran.providerId, turn.model]) !== row.model_key,
      )
    )
      return false;
    const live = this.targets().some((t) => t.id === row.target_id && t.mode === "live");
    const now = this.now();
    const accepted = this.db.transaction(() => {
      const changed = this.db
        .prepare(
          "UPDATE release_reviews SET state='done',updated_at=?,blockers_json=? WHERE attempt_id=? AND state='running'",
        )
        .run(now, JSON.stringify(result.blockers), row.attempt_id);
      if (!changed.changes) return false;
      if (live && result.blockers.length) {
        const id = randomUUID();
        const quote = result.blockers.map((b) => "> " + JSON.stringify(b)).join("\n");
        const text =
          strings.findings(
            language,
            `${row.repo}#${row.pr} ${row.head_sha}`,
            quote,
            !!row.dispute_text,
          ) +
          "\n[" +
          id +
          "]";
        this.db
          .prepare(
            "INSERT INTO release_messages(message_id,attempt_id,server_id,thread_id,repo,pr,head_sha,kind,text,state,next_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'blockers',?,'pending',?,?,?)",
          )
          .run(
            id,
            row.attempt_id,
            address.server_id,
            address.thread_id,
            row.repo,
            row.pr,
            row.head_sha,
            text,
            now,
            now,
            now,
          );
      }
      return true;
    })();
    if (accepted) await this.clean(row);
    return accepted;
  }
  private async clean(row: Review) {
    try {
      await this.io.clean(row);
    } catch (error) {
      this.io.warn(`Review cleanup ${row.attempt_id}: ${String(error).slice(0, 400)}`);
      return;
    }
    this.db.prepare("UPDATE release_reviews SET cleaned=1 WHERE attempt_id=?").run(row.attempt_id);
  }
  private async find(row: Review) {
    try {
      return await this.io.find(row.attempt_id);
    } catch (error) {
      this.io.warn(`Review lookup ${row.attempt_id}: ${String(error).slice(0, 400)}`);
      return undefined;
    }
  }
  private bind(row: Review, id: string) {
    this.db
      .prepare(
        "UPDATE release_reviews SET state='running',thread_id=?,updated_at=? WHERE attempt_id=? AND state='spawning'",
      )
      .run(id, this.now(), row.attempt_id);
  }
  private async resume(thread: string, row: Review) {
    try {
      await this.io.resume(thread, row);
    } catch (error) {
      if (missingThread(error) || usageLimit(String(error))) this.fail(row, String(error));
      else this.io.warn(`Review dispatch ${row.attempt_id}: ${String(error).slice(0, 400)}`);
    }
  }
  // Every model read and every task whose read failed is an author; so is the task the link names
  // now while its model is unread. A provider of one family needs no read.
  private authors(row: Review) {
    const link = this.db
      .prepare<
        [string, number],
        { gap: number; server: string | null; thread: string | null; provider: string | null }
      >(
        // A server that calls in may report a claiming thread that no snapshot lists.
        "SELECT p.provenance_gap AS gap,p.delivery_server_id AS server,p.delivery_thread_id AS thread,COALESCE(t.provider_id,m.provider_id) AS provider FROM pr_links p LEFT JOIN threads_seen t ON t.server_id=p.delivery_server_id AND t.thread_id=p.delivery_thread_id LEFT JOIN relay_metadata m ON m.server=p.delivery_server_id AND m.thread_id=p.delivery_thread_id WHERE p.repo=? AND p.number=?",
      )
      .get(row.repo, row.pr);
    const models = this.db
      .prepare<[string, number], { provider_id: string; model: string }>(
        "SELECT provider_id,model FROM pr_provenance WHERE repo=? AND number=?",
      )
      .all(row.repo, row.pr);
    const claimants = this.db
      .prepare<
        [string, number],
        { server_id: string; thread_id: string; provider_id: string | null; gap: number }
      >(
        "SELECT server_id,thread_id,provider_id,gap FROM pr_claimant_reads WHERE repo=? AND number=?",
      )
      .all(row.repo, row.pr);
    const read = [
      ...models.map((m) => familyOf(m.provider_id, m.model)),
      ...claimants
        .filter((c) => c.gap === 1)
        .map(
          (c) => (c.provider_id === null ? undefined : providerFamily(c.provider_id)) ?? "unknown",
        ),
    ];
    const families = new Set<Family>([...read, ...storedFamilies(row.trailer_families)]);
    const fixed = link?.provider ? providerFamily(link.provider) : undefined;
    const unread =
      !fixed &&
      !claimants.some((c) => c.server_id === link?.server && c.thread_id === link?.thread);
    if (fixed) families.add(fixed);
    else if (unread) families.add("unknown");
    const unknown = read.filter((family) => family === "unknown").length + (unread ? 1 : 0);
    // A gap stored before tasks were told apart stands for an unknown number of tasks.
    // A provider of one family adds that family however many tasks it stands for.
    const ambiguous = claimants.some(
      (c) => c.server_id === "" && (c.provider_id === null || !providerFamily(c.provider_id)),
    );
    return { families, unknown, ambiguous, pending: unread && link?.gap === 0 };
  }
  // Each author whose family is unknown may share it with one reviewer, so `unknown` such authors
  // need passing reviews from `unknown + 1` families. Each later attempt goes to a family that has
  // not passed the head yet.
  private passed(row: Review, authors: ReadonlySet<Family>) {
    const passed = new Set<Family>();
    for (const done of this.db
      .prepare<[string, number, string], Review>(
        "SELECT * FROM release_reviews WHERE repo=? AND pr=? AND head_sha=? AND state='done' AND blockers_json='[]' AND reasoning='high'",
      )
      .all(row.repo, row.pr, row.head_sha)) {
      const family = reviewerFamily(done);
      if (family !== undefined && !authors.has(family)) passed.add(family);
    }
    return passed;
  }
  private excluded(row: Review, authors: ReadonlySet<Family>) {
    return authors.has("unknown") ? new Set([...authors, ...this.passed(row, authors)]) : authors;
  }
  private limited(providerId: string, model: string) {
    return !!this.db
      .prepare("SELECT 1 FROM release_model_limits WHERE model_key=? AND available_at>?")
      .get(JSON.stringify([providerId, model]), this.now());
  }
  // The first configured reviewer of a family still allowed whose model is listed and not limited,
  // with the exact model it runs on.
  private pick(target: Target, excluded: ReadonlySet<Family>) {
    for (const family of reviewerFamilies(excluded))
      for (const [index, m] of target.reviewModels.entries()) {
        const model = this.models.resolve(m);
        if (
          familyOf(m.providerId, m.model) === family &&
          model !== null &&
          !this.limited(m.providerId, model)
        )
          return { index, model: { ...m, model } };
      }
    return undefined;
  }
  // The model a helper task runs on: the first configured reviewer listed and not limited.
  helperModel(target: Target) {
    for (const m of target.reviewModels) {
      const model = this.models.resolve(m);
      if (model !== null && !this.limited(m.providerId, model)) return { ...m, model };
    }
    return undefined;
  }
  // Configured reviewer families that may review a head of these authors, passed or not.
  private eligible(target: Target, authors: ReadonlySet<Family>) {
    return new Set(
      target.reviewModels
        .map((m) => familyOf(m.providerId, m.model))
        .filter((family) => reviewerFamilies(authors).includes(family)),
    );
  }
  // Too few families are configured for the passing reviews the head needs, so none is started.
  private unreachable(
    target: Target,
    authors: { families: ReadonlySet<Family>; unknown: number; ambiguous: boolean },
  ) {
    return authors.ambiguous || this.eligible(target, authors.families).size < authors.unknown + 1;
  }
  // How many reviewing families the head needs, how many passed it, how many are configured, and
  // when the first limited model it waits for is free.
  progress(repo: string, pr: number, head: string): ReviewProgress | null {
    const row = this.latest(repo, pr, head);
    const target = this.targets().find((t) => t.repo === repo && t.id === row?.target_id);
    if (!row || !target) return null;
    const authors = this.authors(row);
    const left = new Set(reviewerFamilies(this.excluded(row, authors.families)));
    const free = target.reviewModels
      .filter((m) => left.has(familyOf(m.providerId, m.model)))
      .flatMap((m) => {
        const model = this.models.resolve(m);
        return model === null ? [] : [{ ...m, model }];
      })
      .map(
        (m) =>
          this.db
            .prepare<[string, number], { available_at: number }>(
              "SELECT available_at FROM release_model_limits WHERE model_key=? AND available_at>?",
            )
            .get(JSON.stringify([m.providerId, m.model]), this.now())?.available_at ?? null,
      );
    const configured = this.eligible(target, authors.families).size;
    return {
      required: authors.ambiguous ? configured + 1 : authors.unknown + 1,
      passed: this.passed(row, authors.families).size,
      configured,
      limitedUntil:
        row.state === "waiting_models" && free.length > 0 && !free.includes(null)
          ? Math.min(...free.filter((at) => at !== null))
          : null,
    };
  }
  // `no_family`: no configured reviewer is of a family still allowed, so only a settings change
  // helps; `waiting_models`: such reviewers exist and are all limited; none when none of them is
  // listed yet, since the review starts by itself once its provider lists one.
  private shortage(target: Target, excluded: ReadonlySet<Family>) {
    const allowed = new Set(reviewerFamilies(excluded));
    const kept = target.reviewModels.filter((m) => allowed.has(familyOf(m.providerId, m.model)));
    if (kept.length === 0) return "no_family";
    return kept.some((m) => this.models.resolve(m) !== null) ? "waiting_models" : null;
  }
  private qualifies(row: Review) {
    const { families, unknown, ambiguous } = this.authors(row);
    const family = reviewerFamily(row);
    if (ambiguous || row.reasoning !== "high" || family === undefined || families.has(family))
      return false;
    return unknown === 0 || row.blockers_json !== "[]" || this.passed(row, families).size > unknown;
  }
  private wait(row: Review, state: string, attention: string | null, from: string[]) {
    this.db
      .prepare(
        `UPDATE release_reviews SET state=?,owner_attention=? WHERE attempt_id=? AND state IN (${from.map(() => "?").join(",")})`,
      )
      .run(state, attention, row.attempt_id, ...from);
  }
  private async release(row: Review, state: string, attention: string | null) {
    this.wait(row, state, attention, ["spawning"]);
    await this.clean(row);
  }
  private async start(row: Review, target: Target) {
    const authors = this.authors(row);
    if (authors.pending) return;
    if (this.unreachable(target, authors)) {
      this.wait(row, "waiting_models", "no_family", ["queued", "waiting_models"]);
      return;
    }
    const excluded = this.excluded(row, authors.families);
    const first = this.pick(target, excluded);
    if (!first) {
      this.wait(row, "waiting_models", this.shortage(target, excluded), [
        "queued",
        "waiting_models",
      ]);
      return;
    }
    const reserved = this.db
      .prepare(
        `UPDATE release_reviews SET state='spawning',owner_attention=NULL,cleaned=0,model_index=?,model_key=?,updated_at=? WHERE attempt_id=? AND state IN ('queued','waiting_models') AND (SELECT COUNT(*) FROM release_reviews WHERE state IN ('spawning','running'))<2`,
      )
      .run(
        first.index,
        JSON.stringify([first.model.providerId, first.model.model]),
        this.now(),
        row.attempt_id,
      );
    if (!reserved.changes) return;
    let work;
    try {
      work = await this.io.prepare(row);
    } catch (error) {
      this.fail(row, String(error));
      return;
    }
    row.trailer_families = JSON.stringify([
      ...new Set([...storedFamilies(row.trailer_families), ...work.families]),
    ]);
    const after = this.authors(row);
    this.db
      .prepare("UPDATE release_reviews SET trailer_families=? WHERE attempt_id=?")
      .run(row.trailer_families, row.attempt_id);
    if (!this.targets().some((t) => t.id === row.target_id && t.mode === "live")) {
      await this.release(row, "queued", null);
      return;
    }
    if (!this.current(row)) {
      this.fail(row, "stale");
      return;
    }
    if (this.unreachable(target, after)) {
      await this.release(row, "waiting_models", "no_family");
      return;
    }
    const left = this.excluded(row, after.families);
    const chosen = this.pick(target, left);
    if (!chosen) {
      await this.release(row, "waiting_models", this.shortage(target, left));
      return;
    }
    row.model_index = chosen.index;
    row.model_key = JSON.stringify([chosen.model.providerId, chosen.model.model]);
    row.reasoning = "high";
    this.db
      .prepare(
        "UPDATE release_reviews SET model_index=?,model_key=?,reasoning='high' WHERE attempt_id=? AND state='spawning'",
      )
      .run(row.model_index, row.model_key, row.attempt_id);
    let id: string | null;
    try {
      id = await this.io.spawn(row, target, work.path, {
        providerId: chosen.model.providerId,
        model: chosen.model.model,
        reasoningLevel: "high",
      });
    } catch (error) {
      const found = await this.find(row);
      if (found === undefined) return;
      id = found;
      if (!id) {
        const message = String(error);
        if (
          !/timeout|timed out|abort|network|fetch failed|connection (lost|reset)|response lost|ECONNRESET|socket hang up/i.test(
            message,
          )
        )
          this.fail(row, message);
        return;
      }
    }
    this.bind(row, id);
    await this.resume(id, row);
  }
  private settleRelayed(messageId: string, state: "superseded" | "pending") {
    this.db
      .prepare(
        "UPDATE release_messages SET state=?,attempts=0,next_at=?,updated_at=? WHERE message_id=? AND state='relayed'",
      )
      .run(state, this.now(), this.now(), messageId);
  }
  // Asked when the server a message was relayed to calls in: hand it over only while it is still the
  // current review's message for that same task. A review that moved on drops it; a changed or lost
  // address returns it to delivery, which sends it to the new author or waits as for any server.
  relayedFate(messageId: string, serverId: ServerId, threadId: string): "send" | "dropped" {
    const message = this.db
      .prepare<[string], Message>("SELECT * FROM release_messages WHERE message_id=?")
      .get(messageId);
    if (
      message?.state !== "relayed" ||
      message.server_id !== serverId ||
      message.thread_id !== threadId
    )
      return "dropped";
    if (DIRECT_MESSAGE_KINDS.has(message.kind)) return "send";
    const row = this.db
      .prepare<[string], Review>("SELECT * FROM release_reviews WHERE attempt_id=?")
      .get(message.attempt_id);
    if (!row || this.latest(row.repo, row.pr, row.head_sha)?.attempt_id !== row.attempt_id) {
      this.settleRelayed(messageId, "superseded");
      return "dropped";
    }
    const address = this.current(row);
    if (address?.server_id === serverId && address.thread_id === threadId) return "send";
    this.settleRelayed(messageId, "pending");
    return "dropped";
  }
  private async deliver(admitted: () => boolean) {
    const messages = this.db
      .prepare<[number], Message>(
        "SELECT * FROM release_messages WHERE (state IN ('pending','failed_retrying') AND next_at<=?) OR (state='undeliverable' AND attempt_id IN (SELECT attempt_id FROM release_reviews WHERE owner_attention='undeliverable')) OR state='relayed' ORDER BY created_at",
      )
      .all(this.now());
    for (const message of messages) {
      if (!admitted()) return;
      const direct = DIRECT_MESSAGE_KINDS.has(message.kind);
      if (direct && (message.state === "undeliverable" || message.state === "relayed")) continue;
      const row = direct
        ? null
        : this.db
            .prepare<[string], Review>("SELECT * FROM release_reviews WHERE attempt_id=?")
            .get(message.attempt_id);
      if (!direct) {
        if (!row || this.latest(row.repo, row.pr, row.head_sha)?.attempt_id !== row.attempt_id) {
          if (message.state === "relayed") this.settleRelayed(message.message_id, "superseded");
          continue;
        }
        const address = this.current(row);
        if (!address) continue;
        // The findings go to the PR's author now, also when the owner moved the link to another
        // task, including after the old task was found missing.
        if (address.thread_id !== message.thread_id || address.server_id !== message.server_id) {
          const moved = this.db.transaction(() => {
            if (
              !this.db
                .prepare(
                  "UPDATE release_messages SET server_id=?,thread_id=?,state=CASE WHEN state IN ('undeliverable','relayed') THEN 'pending' ELSE state END,attempts=CASE WHEN state IN ('undeliverable','relayed') THEN 0 ELSE attempts END WHERE message_id=? AND server_id=? AND thread_id=? AND state IN ('pending','failed_retrying','undeliverable','relayed')",
                )
                .run(
                  address.server_id,
                  address.thread_id,
                  message.message_id,
                  message.server_id,
                  message.thread_id,
                ).changes
            )
              return false;
            this.db
              .prepare(
                "UPDATE release_reviews SET owner_attention=NULL WHERE attempt_id=? AND owner_attention='undeliverable' AND NOT EXISTS (SELECT 1 FROM release_messages WHERE attempt_id=? AND state='undeliverable')",
              )
              .run(row.attempt_id, row.attempt_id);
            return true;
          })();
          if (!moved) continue;
          if (message.state === "undeliverable" || message.state === "relayed")
            message.attempts = 0;
          message.server_id = address.server_id;
          message.thread_id = address.thread_id;
        } else if (message.state === "undeliverable" || message.state === "relayed") continue;
      }
      const attempt = message.attempts + 1;
      const next = this.now() + ([1, 5, 15][attempt - 1] ?? 30) * MINUTE;
      if (
        !this.db
          .prepare(
            "UPDATE release_messages SET attempts=?,next_at=? WHERE message_id=? AND attempts=?",
          )
          .run(attempt, next, message.message_id, message.attempts).changes
      )
        continue;
      try {
        const state = await this.io.send(message, row ?? null);
        this.db
          .prepare(
            "UPDATE release_messages SET state=?,updated_at=?,last_error=NULL WHERE message_id=?",
          )
          .run(state, this.now(), message.message_id);
      } catch (error) {
        const missing = missingThread(error);
        this.db.transaction(() => {
          this.db
            .prepare(
              "UPDATE release_messages SET state=?,updated_at=?,last_error=? WHERE message_id=?",
            )
            .run(
              missing ? "undeliverable" : "failed_retrying",
              this.now(),
              String(error).slice(0, 500),
              message.message_id,
            );
          if (missing && row)
            this.db
              .prepare(
                "UPDATE release_reviews SET owner_attention='undeliverable' WHERE attempt_id=?",
              )
              .run(row.attempt_id);
        })();
      }
    }
  }
  async pass(observedAt: number, admitted: () => boolean = () => true) {
    if (!admitted()) return;
    const now = this.now();
    for (const row of this.db
      .prepare<[], Review>("SELECT * FROM release_reviews WHERE state IN ('spawning','running')")
      .all()) {
      if (!admitted()) return;
      if (row.state === "spawning") {
        const id = await this.find(row);
        if (id === undefined) continue;
        if (id) {
          this.bind(row, id);
          row.thread_id = id;
        }
      }
      if (!this.current(row) || row.updated_at <= now - 30 * MINUTE)
        this.fail(row, "review timeout");
      else if (row.thread_id) await this.resume(row.thread_id, row);
    }
    for (const row of this.db
      .prepare<[], Review>(
        "SELECT * FROM release_reviews WHERE cleaned=0 AND (state IN ('done','failed') OR (state IN ('queued','waiting_models') AND model_key IS NOT NULL))",
      )
      .all())
      await this.clean(row);
    for (const target of this.targets().filter((t) => t.mode === "live")) {
      const pulls = this.db
        .prepare<[string, number], { number: number; head_sha: string }>(
          `SELECT number,head_sha FROM pr_links WHERE repo=? AND observed_at=? AND link_confirmed_at IS NOT NULL AND ${ready} ORDER BY number`,
        )
        .all(target.repo, observedAt);
      for (const pull of pulls) {
        if (!admitted()) return;
        let row = this.latest(target.repo, pull.number, pull.head_sha);
        if (
          !row ||
          (row.state === "done" && !this.qualifies(row)) ||
          (row.state === "failed" && row.owner_attention === null)
        ) {
          this.add(target, target.repo, pull.number, pull.head_sha, row);
          row = this.latest(target.repo, pull.number, pull.head_sha);
        }
        if (row?.state === "queued" || row?.state === "waiting_models")
          await this.start(row, target);
      }
    }
    await this.deliver(admitted);
    if (!admitted()) return;
    this.db
      .prepare(
        `UPDATE release_reviews AS r SET owner_attention='author_silent' WHERE state='done' AND owner_attention IS NULL AND NOT EXISTS (SELECT 1 FROM release_reviews newer WHERE newer.repo=r.repo AND newer.pr=r.pr AND newer.head_sha=r.head_sha AND newer.attempt>r.attempt) AND EXISTS (SELECT 1 FROM pr_links p WHERE p.repo=r.repo AND p.number=r.pr AND p.head_sha=r.head_sha AND p.pr_state='open') AND EXISTS (SELECT 1 FROM release_messages m WHERE m.attempt_id=r.attempt_id AND m.state IN ('sent','queued') AND m.updated_at<=?)`,
      )
      .run(now - 60 * MINUTE);
  }
}
