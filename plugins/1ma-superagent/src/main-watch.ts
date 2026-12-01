import type Database from "better-sqlite3";
import { strings as diagnostics } from "../strings.js";
import { describeError } from "./executors/paging.js";
import type { GitHubReader } from "./github/reader.js";
import type { JournalTail } from "./host-contract.js";
import { judgeMainMove, parseJournal } from "./journal.js";
import type { ReadLanguage } from "./owner-language.js";
import type { QuestionKind, QuestionStore } from "./questions.js";
import type { RepoPolicy } from "./repos.js";

export const BYPASS_KIND = "main_bypass";

export type ReadJournal = (signal: AbortSignal) => Promise<JournalTail>;

export interface MainWatchRow {
  repo: string;
  anchor: string | null;
  observedHead: string;
  state: "ok" | "needs_reconcile" | "bypass" | "unknown";
  detail: string | null;
  checkedAt: number;
}

export interface MainWatchDeps {
  readonly db: Database.Database;
  readonly github: GitHubReader;
  readonly readJournal: ReadJournal;
  readonly enabled: () => boolean;
  readonly policy: () => RepoPolicy;
  readonly questions: QuestionStore;
  readonly readLanguage?: ReadLanguage;
  readonly now: number;
  readonly signal: AbortSignal;
  readonly recordJournal?: (observation: JournalObservation) => Promise<void>;
}

export function mainWatchRows(db: Database.Database): MainWatchRow[] {
  const rows = db.prepare(`SELECT * FROM main_watch ORDER BY repo`).all() as Array<{
    repo: string;
    last_head: string;
    anchor: string | null;
    state: string;
    detail: string | null;
    checked_at: number;
  }>;
  return rows.map((row) => ({
    repo: row.repo,
    anchor: row.anchor,
    observedHead: row.last_head,
    state:
      row.state === "ok" || row.state === "needs_reconcile" || row.state === "bypass"
        ? row.state
        : "unknown",
    detail: row.detail,
    checkedAt: row.checked_at,
  }));
}

export const JOURNAL_STATE_KEY = "train-journal";

export interface JournalObservation {
  readonly at: number;
  readonly status: "ok" | "unconfigured" | "error";
  readonly problem: string | null;
}

export const ROLLBACK_KIND = "main_rollback";

function saver(db: Database.Database) {
  const statement = db.prepare(
    `INSERT INTO main_watch (repo, anchor, last_head, state, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (repo) DO UPDATE SET anchor = excluded.anchor, last_head = excluded.last_head,
       state = excluded.state, detail = excluded.detail, checked_at = excluded.checked_at`,
  );
  return (
    repo: string,
    anchor: string | null,
    observed: string,
    state: MainWatchRow["state"],
    detail: string | null,
    now: number,
  ) => statement.run(repo, anchor, observed, state, detail, now);
}

function transition(row: Pick<MainWatchRow, "anchor" | "observedHead">): string {
  return `${row.anchor ?? "?"}>${row.observedHead}`;
}

function headOf(subject: string) {
  const at = subject.lastIndexOf("@");
  return at < 0 ? null : { repo: subject.slice(0, at), sha: subject.slice(at + 1) };
}

function rowOf(db: Database.Database, repo: string) {
  return mainWatchRows(db).find((candidate) => candidate.repo === repo);
}

const BASELINE = "baseline:";

function baselineOf(subject: string) {
  return subject.startsWith(BASELINE) ? headOf(subject.slice(BASELINE.length)) : null;
}

export function bypassKind(db: Database.Database): QuestionKind {
  const save = saver(db);
  return {
    currentVersion(subject) {
      const target = baselineOf(subject);
      if (target === null) return "1";
      const current = rowOf(db, target.repo);
      return current === undefined ? null : transition(current);
    },
    onAnswer(question, _optionId, now) {
      const target = baselineOf(question.subject);
      if (target !== null)
        save(target.repo, target.sha, target.sha, "ok", "baseline set by the owner", now);
    },
  };
}

async function askBaseline(
  questions: QuestionStore,
  repo: string,
  head: string,
  now: number,
  readLanguage?: ReadLanguage,
): Promise<void> {
  const key = `${BYPASS_KIND}:${BASELINE}${repo}:${head}`;
  for (const waiting of questions.waiting())
    if (waiting.subject.startsWith(`${BASELINE}${repo}@`) && waiting.key !== key)
      questions.cancel(waiting.key);
  await questions.askLocalized(
    {
      key,
      kind: BYPASS_KIND,
      subject: `${BASELINE}${repo}@${head}`,
      expectedVersion: transition({ anchor: null, observedHead: head }),
      card: (strings) => ({
        title: strings.baselineTitle(repo),
        observed: strings.baselineObserved(repo, head),
        affected: strings.baselineAffected,
        recommendation: strings.baselineRecommendation,
        options: [{ id: "ok", label: strings.baselineSet, recommended: false }],
      }),
      priority: 50,
    },
    now,
    readLanguage,
  );
}

export function rollbackKind(db: Database.Database): QuestionKind {
  const save = saver(db);
  return {
    currentVersion(subject) {
      const target = headOf(subject);
      if (target === null) return null;
      const current = rowOf(db, target.repo);
      return current === undefined ? null : transition(current);
    },
    onAnswer(question, optionId, now) {
      const target = headOf(question.subject);
      const current = target === null ? undefined : rowOf(db, target.repo);
      if (target === null || current === undefined || current.observedHead !== target.sha)
        return "stale";
      if (optionId === "yes")
        save(target.repo, target.sha, target.sha, "ok", "rollback confirmed by the owner", now);
      else
        save(
          target.repo,
          target.sha,
          target.sha,
          "bypass",
          "the owner said this was not the train's rollback",
          now,
        );
    },
  };
}

export async function runMainWatch(deps: MainWatchDeps): Promise<string[]> {
  const watched = deps.policy();
  if (!deps.enabled() || watched.connected.size === 0) return [];
  const problems: string[] = [];
  const heads = new Map<string, string>();
  await Promise.all(
    [...watched.connected.keys()].map(async (repo) => {
      try {
        heads.set(repo, await deps.github.mainHead(repo, deps.signal));
      } catch (error) {
        problems.push(`${repo} main: ${describeError(error)}`);
      }
    }),
  );
  let journal: JournalTail;
  try {
    journal = await deps.readJournal(deps.signal);
  } catch (error) {
    journal = { status: "error", message: describeError(error) };
  }
  if (!deps.enabled()) return problems;
  await deps.recordJournal?.({
    at: deps.now,
    status: journal.status,
    problem:
      journal.status === "error"
        ? journal.message
        : journal.status === "unconfigured"
          ? diagnostics.mainCheckNoJournal
          : null,
  });
  if (journal.status === "unconfigured") return [...problems, diagnostics.mainCheckNoJournal];
  if (journal.status === "error") return [...problems, `train journal: ${journal.message}`];
  if (!deps.enabled()) return problems;
  const current = deps.policy();
  const records = parseJournal(journal.text);
  const previous = new Map(mainWatchRows(deps.db).map((row) => [row.repo, row]));
  const save = saver(deps.db);
  for (const [repo, head] of heads) {
    if (!deps.enabled()) return problems;
    if (!current.connected.has(repo)) continue;
    const before = previous.get(repo);
    if (before === undefined) {
      save(repo, head, head, "ok", "first observation", deps.now);
      continue;
    }
    const anchor = before.anchor;
    if (anchor === null) {
      save(repo, null, head, "needs_reconcile", "no confirmed head to compare with", deps.now);
      await askBaseline(deps.questions, repo, head, deps.now, deps.readLanguage);
      continue;
    }
    if (before.state !== "needs_reconcile" && before.observedHead === head) continue;
    const verdict = judgeMainMove(records, repo, anchor, head, journal.truncated);
    if (verdict.kind === "explained") {
      save(repo, head, head, "ok", null, deps.now);
    } else if (verdict.kind === "needs_reconcile") {
      save(repo, anchor, head, "needs_reconcile", verdict.detail, deps.now);
    } else if (verdict.kind === "rollback") {
      save(
        repo,
        anchor,
        head,
        "needs_reconcile",
        `main moved to ${head.slice(0, 12)} after attempt ${verdict.attempt} was rolled back; waiting for the owner`,
        deps.now,
      );
      await deps.questions.askLocalized(
        {
          key: `${ROLLBACK_KIND}:${repo}:${anchor}>${head}`,
          kind: ROLLBACK_KIND,
          subject: `${repo}@${head}`,
          expectedVersion: transition({ anchor, observedHead: head }),
          card: (strings) => ({
            title: strings.rollbackTitle(repo),
            observed: strings.rollbackObserved(repo, anchor, head, verdict.attempt),
            affected: strings.rollbackAffected,
            recommendation: strings.rollbackRecommendation,
            options: [
              { id: "yes", label: strings.rollbackYes, recommended: false },
              { id: "no", label: strings.rollbackNo, recommended: false },
            ],
          }),
          priority: 50,
        },
        deps.now,
        deps.readLanguage,
      );
    } else {
      save(repo, head, head, "bypass", verdict.detail, deps.now);
      await deps.questions.askLocalized(
        {
          key: `${BYPASS_KIND}:${repo}:${head}`,
          kind: BYPASS_KIND,
          subject: `${repo}@${head}`,
          expectedVersion: "1",
          card: (strings) => ({
            title: strings.bypassTitle(repo),
            observed: strings.bypassObserved(repo, head),
            affected: strings.bypassAffected,
            recommendation: strings.bypassRecommendation,
            options: [{ id: "ok", label: strings.bypassAck, recommended: true }],
          }),
          priority: 50,
        },
        deps.now,
        deps.readLanguage,
      );
    }
  }
  return problems;
}
