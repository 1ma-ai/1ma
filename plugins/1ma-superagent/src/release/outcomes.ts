import type Database from "better-sqlite3";
import type { Target } from "./contract.js";
import { ReleaseStore } from "./store.js";

export const OUTCOME_DAYS = { default: 7, max: 31 } as const;
const ROWS = 10;
const TEXT = 200;

type Counted = { key: string | null; n: number };

const iso = (at: number) => new Date(at).toISOString();
const cut = (text: string | null) => (text === null ? null : text.slice(0, TEXT));
const hours = (ms: number) => Math.round(ms / 360_000) / 10;
const counts = (rows: readonly Counted[]) =>
  Object.fromEntries(rows.map((row) => [row.key ?? "none", row.n]));

// What happened to one release target's merges, deploys, stops and reviews in [from, to): counts and
// the newest few cases, so a weekly review can name what failed and what the review let through.
export function releaseOutcomes(db: Database.Database, target: Target, from: number, to: number) {
  const id = target.id;
  const window = [id, from, to] as const;
  const all = <T>(sql: string, ...params: unknown[]) => db.prepare(sql).all(...params) as T[];
  const mergedInto = (commit: string) =>
    all<{ pr: number }>(
      `SELECT pr FROM release_landings WHERE target_id = ? AND kind = 'merge' AND state = 'merged'
         AND merge_sha = ? ORDER BY pr`,
      id,
      commit,
    ).map((row) => row.pr);

  const landings =
    target.landing === "github"
      ? {
          merges: counts(
            all<Counted>(
              `SELECT state AS key, COUNT(*) AS n FROM release_landings
               WHERE target_id = ? AND kind = 'merge' AND ended_at >= ? AND ended_at < ? GROUP BY state`,
              ...window,
            ),
          ),
          deploys: counts(
            all<Counted>(
              `SELECT state AS key, COUNT(*) AS n FROM release_landings
               WHERE target_id = ? AND kind = 'deploy' AND ended_at >= ? AND ended_at < ? GROUP BY state`,
              ...window,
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
             WHERE target_id = ? AND kind = 'deploy' AND state IN ('failed', 'not_run', 'stopped')
               AND ended_at >= ? AND ended_at < ? ORDER BY ended_at DESC LIMIT ${ROWS}`,
            ...window,
          ).map((row) => {
            const after = db
              .prepare(
                `SELECT commit_sha, ended_at FROM release_landings
                 WHERE target_id = ? AND kind = 'deploy' AND state = 'done' AND created_at > ?
                 ORDER BY created_at LIMIT 1`,
              )
              .get(id, row.created_at) as { commit_sha: string; ended_at: number } | undefined;
            return {
              at: iso(row.ended_at),
              commit: row.commit_sha,
              outcome: row.state,
              detail: cut(row.detail),
              prs: mergedInto(row.commit_sha),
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
          runs: counts(
            all<Counted>(
              `SELECT outcome AS key, COUNT(*) AS n FROM release_runs
               WHERE target_id = ? AND step IN ('done', 'failed') AND created_at >= ? AND created_at < ?
               GROUP BY outcome`,
              ...window,
            ),
          ),
          failedRuns: all<{
            created_at: number;
            outcome: string | null;
            detail: string | null;
            prs: string;
          }>(
            `SELECT created_at, outcome, detail,
               (SELECT json_group_array(json_extract(j.value, '$.pr')) FROM json_each(heads_json) j) AS prs
             FROM release_runs
             WHERE target_id = ? AND step IN ('done', 'failed') AND created_at >= ? AND created_at < ?
               AND COALESCE(outcome, '') NOT IN ('released', 'nothing', 'shadow')
             ORDER BY created_at DESC LIMIT ${ROWS}`,
            ...window,
          ).map((row) => ({
            at: iso(row.created_at),
            outcome: row.outcome,
            detail: cut(row.detail),
            prs: JSON.parse(row.prs) as number[],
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
     WHERE target_id = ? AND state = 'closed' AND updated_at >= ? AND updated_at < ?
     ORDER BY updated_at DESC LIMIT ${ROWS}`,
    ...window,
  );
  const reviewHeads = `FROM release_reviews WHERE target_id = ? AND created_at >= ? AND created_at < ?`;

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
           WHERE target_id = ? AND state = 'closed' AND updated_at >= ? AND updated_at < ?
           GROUP BY outcome`,
          ...window,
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
        all<Counted>(`SELECT state AS key, COUNT(*) AS n ${reviewHeads} GROUP BY state`, ...window),
      ),
      heads: (
        db
          .prepare(`SELECT COUNT(DISTINCT pr || ' ' || head_sha) AS n ${reviewHeads}`)
          .get(...window) as { n: number }
      ).n,
      reviewedAgain: (
        db
          .prepare(
            `SELECT COUNT(DISTINCT pr || ' ' || head_sha) AS n ${reviewHeads} AND attempt > 1`,
          )
          .get(...window) as { n: number }
      ).n,
      withBlockers: all<{ pr: number; head_sha: string; blockers: number }>(
        `SELECT pr, head_sha, MAX(json_array_length(blockers_json)) AS blockers ${reviewHeads}
           AND json_array_length(blockers_json) > 0
         GROUP BY pr, head_sha ORDER BY MAX(created_at) DESC LIMIT ${ROWS}`,
        ...window,
      ).map((row) => ({ pr: row.pr, head: row.head_sha, blockers: row.blockers })),
    },
  };
}
