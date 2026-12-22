// The verdict of the main build for one commit. Plain JavaScript with Node
// built-ins only, because two programs share it: a release plugin, which
// decides what to merge and deploy, and scripts/release-linux.mjs, which runs
// from a bare tree at the commit it installs and must reach the same verdict.

export const BUILD_EVENTS = Object.freeze(["push", "schedule", "workflow_dispatch"]);
const RED = new Set(["failure", "timed_out", "startup_failure"]);
const UNFINISHED = new Set(["queued", "in_progress", "waiting", "requested", "pending"]);
const JOBS_PER_PAGE = 100;

export function workflowRunsPath(repo, workflow, sha) {
  return `/repos/${repo}/actions/workflows/${encodeURIComponent(workflow)}/runs?head_sha=${sha}&branch=main&per_page=100`;
}

export function runJobsPath(repo, runId) {
  return `/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=${JOBS_PER_PAGE}`;
}

// The run that decides: the newest run of the workflow on main for this exact
// commit from a main event. A run cancelled as a whole (the concurrency group
// cancels a run when a newer one starts) gives way to the next older one; no
// other older run ever stands in for a newer one.
export function currentRun(runs, sha) {
  const eligible = runs
    .filter(
      (run) =>
        run.head_sha === sha && run.head_branch === "main" && BUILD_EVENTS.includes(run.event),
    )
    .toSorted((a, b) => b.id - a.id);
  return (
    eligible.find((run) => !(run.status === "completed" && run.conclusion === "cancelled")) ?? null
  );
}

// green: every listed job succeeded. red: a listed job failed, or the run
// failed before it could start any. running: nothing red yet and the run or a
// listed job is unfinished. none: anything else, including a listed job that
// is missing from a finished run (renamed, removed or skipped).
export function runVerdict(run, jobs, buildJobs) {
  const listed = jobs.filter((job) => buildJobs.includes(job.name));
  if (listed.some((job) => RED.has(job.conclusion))) return "red";
  if (run.status !== "completed") return "running";
  if (run.conclusion === "startup_failure") return "red";
  if (listed.some((job) => UNFINISHED.has(job.status))) return "running";
  const present = buildJobs.every((name) => listed.some((job) => job.name === name));
  if (present && listed.every((job) => job.conclusion === "success")) return "green";
  return "none";
}

// Without a list of jobs the whole run decides.
function wholeVerdict(run) {
  if (run.status !== "completed") return "running";
  if (run.conclusion === "success") return "green";
  return RED.has(run.conclusion) ? "red" : "none";
}

// get(request) takes { op: "workflowRuns", repo, workflow, sha } or
// { op: "runJobs", repo, runId } (paths: workflowRunsPath, runJobsPath) and
// resolves to { status: "ok", body } | { status: "missing" } |
// { status: "error", message }. "missing" is GitHub's 404 for the workflow
// file: the build is missing, not unknown. Any other failure throws, so the
// caller treats the verdict as a fact it could not read.
export async function readBuildVerdict(get, { repo, workflow, sha, buildJobs }) {
  const runs = await get({ op: "workflowRuns", repo, workflow, sha });
  if (runs.status === "missing") return "none";
  if (runs.status !== "ok") throw new Error(`workflow runs of ${sha}: ${runs.message}`);
  const run = currentRun(parseRuns(runs.body), sha);
  if (run === null) return "none";
  if (buildJobs === null) return wholeVerdict(run);
  const jobs = await get({ op: "runJobs", repo, runId: run.id });
  if (jobs.status !== "ok")
    throw new Error(
      `jobs of run ${run.id}: ${jobs.status === "missing" ? "not found" : jobs.message}`,
    );
  return runVerdict(run, parseJobs(jobs.body), buildJobs);
}

function parseJson(body, what) {
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`${what}: not JSON`);
  }
}

const text = (value) => typeof value === "string";
const textOrNull = (value) => value === null || typeof value === "string";

function parseRuns(body) {
  const json = parseJson(body, "workflow runs");
  const runs = json?.workflow_runs;
  if (!Array.isArray(runs) || typeof json.total_count !== "number")
    throw new Error("workflow runs: unexpected shape");
  if (json.total_count > runs.length)
    throw new Error(`workflow runs: ${json.total_count} runs, more than one page`);
  for (const run of runs)
    if (
      !Number.isSafeInteger(run?.id) ||
      !text(run.head_sha) ||
      !textOrNull(run.head_branch) ||
      !text(run.event) ||
      !text(run.status) ||
      !textOrNull(run.conclusion)
    )
      throw new Error("workflow runs: unexpected run shape");
  return runs;
}

function parseJobs(body) {
  const json = parseJson(body, "jobs");
  const jobs = json?.jobs;
  if (!Array.isArray(jobs) || typeof json.total_count !== "number")
    throw new Error("jobs: unexpected shape");
  if (json.total_count > jobs.length)
    throw new Error(`jobs: ${json.total_count}, more than one page`);
  for (const job of jobs)
    if (!text(job?.name) || !text(job.status) || !textOrNull(job.conclusion))
      throw new Error("jobs: unexpected job shape");
  return jobs;
}
