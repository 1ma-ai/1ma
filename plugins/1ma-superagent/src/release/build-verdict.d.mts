export type BuildVerdict = "green" | "red" | "running" | "none";

export interface WorkflowRun {
  readonly id: number;
  readonly head_sha: string;
  readonly head_branch: string | null;
  readonly event: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export interface WorkflowJob {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
}

export type BuildRequest =
  | { op: "workflowRuns"; repo: string; workflow: string; sha: string }
  | { op: "runJobs"; repo: string; runId: number };

export type BuildGet = (
  request: BuildRequest,
) => Promise<
  { status: "ok"; body: string } | { status: "missing" } | { status: "error"; message: string }
>;

export const BUILD_EVENTS: readonly string[];
export function workflowRunsPath(repo: string, workflow: string, sha: string): string;
export function runJobsPath(repo: string, runId: number): string;
export function currentRun(runs: readonly WorkflowRun[], sha: string): WorkflowRun | null;
export function runVerdict(
  run: WorkflowRun,
  jobs: readonly WorkflowJob[],
  buildJobs: readonly string[],
): BuildVerdict;
export function readBuildVerdict(
  get: BuildGet,
  build: { repo: string; workflow: string; sha: string; buildJobs: readonly string[] },
): Promise<BuildVerdict>;
