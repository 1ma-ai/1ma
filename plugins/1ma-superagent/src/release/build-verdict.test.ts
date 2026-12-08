import { describe, expect, it } from "vitest";
import {
  type BuildGet,
  type BuildRequest,
  type WorkflowJob,
  type WorkflowRun,
  currentRun,
  readBuildVerdict,
  runJobsPath,
  runVerdict,
  workflowRunsPath,
} from "./build-verdict.mjs";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const BUILD_JOBS = ["Lint, typecheck, test, build", "Workflow files are valid"];

function run(id: number, overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id,
    head_sha: SHA,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    ...overrides,
  };
}

function job(name: string, conclusion: string | null, status = "completed"): WorkflowJob {
  return { name, status, conclusion };
}

const green = [
  job("Lint, typecheck, test, build", "success"),
  job("Workflow files are valid", "success"),
];

describe("the run that decides a commit's build", () => {
  it("takes the newest run of this commit from a main event", () => {
    expect(currentRun([run(1), run(3), run(2)], SHA)?.id).toBe(3);
  });

  it("ignores runs of other commits, other branches and pull request events", () => {
    const runs = [
      run(5, { head_sha: OTHER }),
      run(6, { head_branch: "feature" }),
      run(7, { event: "pull_request" }),
      run(2),
    ];
    expect(currentRun(runs, SHA)?.id).toBe(2);
  });

  it("counts scheduled and manual runs on main", () => {
    expect(currentRun([run(1), run(4, { event: "schedule" })], SHA)?.id).toBe(4);
    expect(currentRun([run(1), run(4, { event: "workflow_dispatch" })], SHA)?.id).toBe(4);
  });

  it("falls back past a cancelled run only, never past a failed or running one", () => {
    expect(currentRun([run(1), run(2, { conclusion: "cancelled" })], SHA)?.id).toBe(1);
    expect(currentRun([run(1), run(2, { conclusion: "failure" })], SHA)?.id).toBe(2);
    expect(currentRun([run(1), run(2, { status: "in_progress", conclusion: null })], SHA)?.id).toBe(
      2,
    );
  });

  it("finds no run when every eligible run was cancelled", () => {
    expect(currentRun([run(1, { conclusion: "cancelled" })], SHA)).toBeNull();
    expect(currentRun([], SHA)).toBeNull();
  });
});

describe("the verdict of one run", () => {
  it("is green when every listed job succeeded", () => {
    expect(runVerdict(run(1), green, BUILD_JOBS)).toBe("green");
  });

  it("ignores jobs that are not listed, such as the drift check", () => {
    const jobs = [...green, job("Build against latest bb (drift check)", "failure")];
    expect(runVerdict(run(1, { conclusion: "failure" }), jobs, BUILD_JOBS)).toBe("green");
  });

  it("is red as soon as a listed job fails, even while the run goes on", () => {
    const jobs = [job(BUILD_JOBS[0]!, "failure"), job(BUILD_JOBS[1]!, null, "in_progress")];
    expect(runVerdict(run(1, { status: "in_progress", conclusion: null }), jobs, BUILD_JOBS)).toBe(
      "red",
    );
    expect(runVerdict(run(1), [job(BUILD_JOBS[0]!, "timed_out"), green[1]!], BUILD_JOBS)).toBe(
      "red",
    );
  });

  it("is red when the run failed before starting any job", () => {
    expect(runVerdict(run(1, { conclusion: "startup_failure" }), [], BUILD_JOBS)).toBe("red");
  });

  it("is running while the run or a listed job is unfinished", () => {
    expect(runVerdict(run(1, { status: "queued", conclusion: null }), [], BUILD_JOBS)).toBe(
      "running",
    );
    const queued = [green[0]!, job(BUILD_JOBS[1]!, null, "queued")];
    expect(runVerdict(run(1), queued, BUILD_JOBS)).toBe("running");
  });

  it("is none when a listed job is missing or skipped after the run finished", () => {
    expect(runVerdict(run(1), [green[0]!], BUILD_JOBS)).toBe("none");
    expect(runVerdict(run(1), [green[0]!, job(BUILD_JOBS[1]!, "skipped")], BUILD_JOBS)).toBe(
      "none",
    );
  });
});

type Answer = Awaited<ReturnType<BuildGet>>;

function github(answers: { runs: Answer; jobs?: Answer }) {
  const requests: BuildRequest[] = [];
  const get: BuildGet = async (request) => {
    requests.push(request);
    if (request.op === "workflowRuns") return answers.runs;
    return answers.jobs ?? { status: "error", message: "jobs not scripted" };
  };
  return { get, requests };
}

const ok = (body: unknown): Answer => ({ status: "ok", body: JSON.stringify(body) });
const runsBody = (runs: WorkflowRun[]) => ok({ total_count: runs.length, workflow_runs: runs });
const jobsBody = (jobs: WorkflowJob[]) => ok({ total_count: jobs.length, jobs });
const build = { repo: "example/app", workflow: "ci.yml", sha: SHA, buildJobs: BUILD_JOBS };

describe("reading a commit's build from GitHub", () => {
  it("reads the runs, then the jobs of the run that decides", async () => {
    const { get, requests } = github({ runs: runsBody([run(9)]), jobs: jobsBody(green) });
    expect(await readBuildVerdict(get, build)).toBe("green");
    expect(requests).toEqual([
      { op: "workflowRuns", repo: "example/app", workflow: "ci.yml", sha: SHA },
      { op: "runJobs", repo: "example/app", runId: 9 },
    ]);
  });

  it("treats a removed workflow as a missing build, not as an unreadable one", async () => {
    const { get, requests } = github({ runs: { status: "missing" } });
    expect(await readBuildVerdict(get, build)).toBe("none");
    expect(requests).toHaveLength(1);
  });

  it("reads no jobs when no run is eligible", async () => {
    const { get, requests } = github({ runs: runsBody([run(9, { event: "pull_request" })]) });
    expect(await readBuildVerdict(get, build)).toBe("none");
    expect(requests).toHaveLength(1);
  });

  it("throws when the runs or the jobs cannot be read", async () => {
    await expect(
      readBuildVerdict(github({ runs: { status: "error", message: "HTTP 403" } }).get, build),
    ).rejects.toThrow("HTTP 403");
    await expect(
      readBuildVerdict(
        github({ runs: runsBody([run(9)]), jobs: { status: "missing" } }).get,
        build,
      ),
    ).rejects.toThrow("not found");
  });

  it("throws rather than decide from part of a list", async () => {
    const morePages = ok({ total_count: 101, workflow_runs: [run(9)] });
    await expect(readBuildVerdict(github({ runs: morePages }).get, build)).rejects.toThrow(
      "more than one page",
    );
    const moreJobs = ok({ total_count: 3, jobs: green });
    await expect(
      readBuildVerdict(github({ runs: runsBody([run(9)]), jobs: moreJobs }).get, build),
    ).rejects.toThrow("more than one page");
  });

  it("throws on a body of the wrong shape", async () => {
    for (const body of [
      ok({ workflow_runs: [] }),
      ok({ total_count: 1, workflow_runs: [{ id: 1 }] }),
    ])
      await expect(readBuildVerdict(github({ runs: body }).get, build)).rejects.toThrow("shape");
    await expect(
      readBuildVerdict(github({ runs: { status: "ok", body: "<html>" } }).get, build),
    ).rejects.toThrow("not JSON");
  });

  it("asks GitHub for the main runs of the exact commit and the latest job attempt", () => {
    expect(workflowRunsPath("example/app", "ci.yml", SHA)).toBe(
      `/repos/example/app/actions/workflows/ci.yml/runs?head_sha=${SHA}&branch=main&per_page=100`,
    );
    expect(runJobsPath("example/app", 9)).toBe(
      "/repos/example/app/actions/runs/9/jobs?filter=latest&per_page=100",
    );
  });
});
