import type Database from "better-sqlite3";
import type { Target } from "./contract.js";
import { KEEP_MS, ReleaseStore } from "./store.js";

const DAY = 86_400_000;
// Finished landings are pruned after KEEP_MS, so a window ends a day short of it.
export const OUTCOME_DAYS = { default: 7, max: Math.floor(KEEP_MS / DAY) - 1 } as const;
const ROWS = 10;
const TEXT = 200;

type Counted = { key: string | null; n: number };

const iso = (at: number) => new Date(at).toISOString();
const cut = (text: string | null) => (text === null ? null : text.slice(0, TEXT));
const hours = (ms: number) => Math.round(ms / 360_000) / 10;
const counts = (rows: readonly Counted[]) =>
  Object.fromEntries(rows.map((row) => [row.key ?? "none", row.n]));
const some = (prs: readonly number[]) => ({ prs: prs.slice(0, ROWS), prCount: prs.length });

// What happened to one release target's merges, deploys, stops and reviews in [from, to): counts and
// the newest few cases, so a weekly review can name what failed and what the review let through.
// Rows that store a repository count only when it is the target's: deploys and runs written before
// they stored one count for none. The others belong to the id, which the settings refuse to
// reuse for another repository while its history lasts.
export function releaseOutcomes(db: Database.Database, target: Target, from: number, to: number) {
  const id = target.id;
  const window = [id, from, to] as const;
  const owned = [id, target.repo, from, to] as const;
  const all = <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[];
  const mergedInto = (commit: string) =>
    all<{ pr: number }>(
      `SELECT pr FROM release_landings WHERE target_id = ? AND repo = ? AND kind = 'merge'
         AND state = 'merged' AND merge_sha = ? ORDER BY pr`,
      id,
      target.repo,
      commit,
    ).map((row) => row.pr);

  const landings =
    target.landing === "github"
      ? {
          merges: counts(
            all<Counted>(
              `SELECT state AS key, COUNT(*) AS n FROM release_landings
               WHERE target_id = ? AND repo = ? AND kind = 'merge' AND ended_at >= ? AND ended_at < ?
               GROUP BY state`,
              ...owned,
            ),
          ),
          deploys: counts(
            all<Counted>(
              `SELECT state AS key, COUNT(*) AS n FROM release_landings
               WHERE target_id = ? AND deploy_repo = ? AND kind = 'deploy'
                 AND ended_at >= ? AND ended_at < ? GROUP BY state`,
              ...owned,
            ),
          ),
          // Each failed deploy, the pull requests merged as its commit, and the first deploy that
          // succeeded after it: the same commit (a retry fixed it) or a later one (a fix-forward).
          failedDeploys: all<{
            created_at: number;
            ended_at: number;
            commit_sha: string;
            state: string;
            detail: string | null;
          }>(
            `SELECT created_at, ended_at, commit_sha, state, detail FROM release_landings
             WHERE target_id = ? AND deploy_repo = ? AND kind = 'deploy'
               AND state IN ('failed', 'not_run', 'stopped')
               AND ended_at >= ? AND ended_at < ? ORDER BY ended_at DESC LIMIT ${ROWS}`,
            ...owned,
          ).map((row) => {
            const after = db
              .prepare(
                `SELECT commit_sha, ended_at FROM release_landings
                 WHERE target_id = ? AND deploy_repo = ? AND kind = 'deploy' AND state = 'done'
                   AND created_at > ? ORDER BY created_at LIMIT 1`,
              )
              .get(id, target.repo, row.created_at) as
              | { commit_sha: string; ended_at: number }
              | undefined;
            return {
              at: iso(row.ended_at),
              commit: row.commit_sha,
              outcome: row.state,
              detail: cut(row.detail),
              ...some(mergedInto(row.commit_sha)),
              nextDone:
                after === undefined
                  ? null
                  : {
                      commit: after.commit_sha,
                      sameCommit: after.commit_sha === row.commit_sha,
                      hoursLater: hours(after.ended_at - row.ended_at),
                    },
            };
          }),
        }
      : {
          // A run counts in the window it finished in.
          runs: counts(
            all<Counted>(
              `SELECT outcome AS key, COUNT(*) AS n FROM release_runs
               WHERE target_id = ? AND repo = ? AND step IN ('done', 'failed')
                 AND updated_at >= ? AND updated_at < ?
               GROUP BY outcome`,
              ...owned,
            ),
          ),
          // A failed step, or an outcome other than a release, nothing to release or a shadow pass.
          failedRuns: all<{
            updated_at: number;
            step: string;
            outcome: string | null;
            detail: string | null;
            prs: string;
          }>(
            `SELECT updated_at, step, outcome, detail,
               (SELECT json_group_array(json_extract(j.value, '$.pr')) FROM json_each(heads_json) j) AS prs
             FROM release_runs
             WHERE target_id = ? AND repo = ? AND step IN ('done', 'failed')
               AND updated_at >= ? AND updated_at < ?
               AND (step = 'failed' OR COALESCE(outcome, '') NOT IN ('released', 'nothing', 'shadow'))
             ORDER BY updated_at DESC LIMIT ${ROWS}`,
            ...owned,
          ).map((row) => ({
            at: iso(row.updated_at),
            step: row.step,
            outcome: row.outcome,
            detail: cut(row.detail),
            ...some(JSON.parse(row.prs) as number[]),
          })),
        };

  const incidentTasks = all<{
    cause: string;
    outcome: string;
    summary: string | null;
    created_at: number;
    updated_at: number;
  }>(
    `SELECT cause, outcome, summary, created_at, updated_at FROM release_incident_tasks
     WHERE target_id = ? AND repo = ? AND state = 'closed' AND updated_at >= ? AND updated_at < ?
     ORDER BY updated_at DESC LIMIT ${ROWS}`,
    ...owned,
  );
  // Attempts count in the window they started in; verdicts in the window they came back in.
  const started = `FROM release_reviews WHERE target_id = ? AND repo = ? AND created_at >= ? AND created_at < ?`;

  return {
    target: id,
    repo: target.repo,
    landing: target.landing,
    from: iso(from),
    to: iso(to),
    ...landings,
    stops: {
      journaled: counts(
        all<Counted>(
          `SELECT kind AS key, COUNT(*) AS n FROM release_incidents
           WHERE target_id = ? AND at >= ? AND at < ? GROUP BY kind`,
          ...window,
        ),
      ),
      // Commands that took effect, by who gave them: person, coworker or incident.
      commands: counts(
        all<Counted>(
          `SELECT CASE WHEN instr(actor, ':') > 0 THEN substr(actor, 1, instr(actor, ':') - 1)
                  ELSE actor END || ' ' || action AS key, COUNT(*) AS n
           FROM release_acts WHERE target_id = ? AND at >= ? AND at < ? AND outcome = 'done'
           GROUP BY key`,
          ...window,
        ),
      ),
      openHolds: new ReleaseStore(db).holds(id).map((hold) => ({
        cause: hold.cause,
        reason: cut(hold.reason),
        hours: hours(to - hold.since),
      })),
    },
    incidentTasks: {
      outcomes: counts(
        all<Counted>(
          `SELECT outcome AS key, COUNT(*) AS n FROM release_incident_tasks
           WHERE target_id = ? AND repo = ? AND state = 'closed' AND updated_at >= ? AND updated_at < ?
           GROUP BY outcome`,
          ...owned,
        ),
      ),
      newest: incidentTasks.map((task) => ({
        cause: task.cause,
        outcome: task.outcome,
        hours: hours(task.updated_at - task.created_at),
        summary: cut(task.summary),
      })),
    },
    reviews: {
      attempts: counts(
        all<Counted>(`SELECT state AS key, COUNT(*) AS n ${started} GROUP BY state`, ...owned),
      ),
      heads: (
        db
          .prepare(`SELECT COUNT(DISTINCT pr || ' ' || head_sha) AS n ${started}`)
          .get(...owned) as {
          n: number;
        }
      ).n,
      reviewedAgain: (
        db
          .prepare(`SELECT COUNT(DISTINCT pr || ' ' || head_sha) AS n ${started} AND attempt > 1`)
          .get(...owned) as { n: number }
      ).n,
      withBlockers: all<{ pr: number; head_sha: string; blockers: number }>(
        `SELECT pr, head_sha, MAX(json_array_length(blockers_json)) AS blockers FROM release_reviews
         WHERE target_id = ? AND repo = ? AND state = 'done' AND updated_at >= ? AND updated_at < ?
           AND json_array_length(blockers_json) > 0
         GROUP BY pr, head_sha ORDER BY MAX(updated_at) DESC LIMIT ${ROWS}`,
        ...owned,
      ).map((row) => ({ pr: row.pr, head: row.head_sha, blockers: row.blockers })),
    },
  };
}
