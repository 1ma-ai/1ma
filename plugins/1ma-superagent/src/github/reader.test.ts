import { describe, expect, it } from "vitest";
import type { GhRequest } from "../host-contract.js";
import { ghPath } from "../host-contract.js";
import { GitHubWaiting, RECENT_PAGE_SIZE, createGitHubReader } from "./reader.js";

function apiPull(number: number, updatedAt: string, overrides: Record<string, unknown> = {}) {
  return {
    number,
    state: "open",
    merged_at: null,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: updatedAt,
    user: { login: "Mac-Bot" },
    head: { ref: `feature/${number}`, sha: `sha${number}`, repo: { full_name: "Example/App" } },
    draft: true,
    base: { ref: "dev", repo: { full_name: "Example/App" } },
    ...overrides,
  };
}

describe("GitHub reader", () => {
  it("reads a merged PR with its head and author", async () => {
    const reader = createGitHubReader(async () => ({
      status: "ok",
      body: JSON.stringify(
        apiPull(3, "2026-11-14T10:00:00Z", { state: "closed", merged_at: "2026-11-14T10:00:00Z" }),
      ),
    }));
    expect(await reader.pull("example/app", 3, new AbortController().signal)).toEqual({
      repo: "example/app",
      number: 3,
      state: "merged",
      draft: true,
      baseRef: "dev",
      author: "mac-bot",
      headRepo: "example/app",
      headRef: "feature/3",
      headSha: "sha3",
      createdAt: Date.parse("2026-11-01T00:00:00Z"),
      updatedAt: Date.parse("2026-11-14T10:00:00Z"),
    });
  });

  it("stops listing recent PRs at the first one older than the cursor", async () => {
    const pages: number[] = [];
    const page1 = Array.from({ length: RECENT_PAGE_SIZE }, (_, index) =>
      apiPull(100 - index, "2026-11-14T10:00:00Z"),
    );
    const page2 = [apiPull(50, "2026-11-14T09:00:00Z"), apiPull(49, "2026-11-01T00:00:00Z")];
    const reader = createGitHubReader(async (request) => {
      const page = request.op === "recentPulls" ? request.page : 0;
      pages.push(page);
      return { status: "ok", body: JSON.stringify(page === 1 ? page1 : page2) };
    });
    const result = await reader.recentPulls(
      "example/app",
      Date.parse("2026-11-10T00:00:00Z"),
      new AbortController().signal,
    );
    expect(result.complete).toBe(true);
    expect(result.pulls.map((pull) => pull.number)).toContain(50);
    expect(result.pulls.map((pull) => pull.number)).not.toContain(49);
    expect(pages).toEqual([1, 2]);
  });

  it("turns a gh failure and an unexpected answer into errors", async () => {
    const failing = createGitHubReader(async () => ({ status: "error", message: "HTTP 404" }));
    await expect(failing.pull("example/app", 1, new AbortController().signal)).rejects.toThrow(
      "HTTP 404",
    );
    const odd = createGitHubReader(async () => ({ status: "ok", body: '{"number": "one"}' }));
    await expect(odd.pull("example/app", 1, new AbortController().signal)).rejects.toThrow(
      "unexpected shape",
    );
  });

  it("reads a build: a removed workflow is a missing build, any other failure is unreadable", async () => {
    const sha = "c".repeat(40);
    const build = { repo: "example/app", workflow: "ci.yml", sha, buildJobs: ["check"] };
    const signal = new AbortController().signal;
    const removed = createGitHubReader(async () => ({
      status: "error",
      message: "HTTP 404",
      httpStatus: 404,
    }));
    expect(await removed.buildVerdict(build, signal)).toBe("none");
    const forbidden = createGitHubReader(async () => ({
      status: "error",
      message: "HTTP 403",
      httpStatus: 403,
    }));
    await expect(forbidden.buildVerdict(build, signal)).rejects.toThrow("HTTP 403");
    const offline = createGitHubReader(async () => ({ status: "error", message: "network" }));
    await expect(offline.buildVerdict(build, signal)).rejects.toThrow("network");
    const waiting = new GitHubWaiting(Date.UTC(2026, 11, 10, 13), "primary");
    const limited = createGitHubReader(async () => {
      throw waiting;
    });
    await expect(limited.buildVerdict(build, signal)).rejects.toBe(waiting);
  });
});

describe("GitHub reads of the landing", () => {
  const signal = new AbortController().signal;
  const M = "a".repeat(40);
  const H = "b".repeat(40);
  const X = "c".repeat(40);

  function github(answers: Record<string, unknown>) {
    const requests: GhRequest[] = [];
    const reader = createGitHubReader(async (request) => {
      requests.push(request);
      const path = ghPath(request);
      if (!(path in answers)) return { status: "error", message: "HTTP 404", httpStatus: 404 };
      return { status: "ok", body: JSON.stringify(answers[path]) };
    });
    return { reader, requests };
  }

  const detail = {
    number: 7,
    state: "open",
    merged: false,
    draft: false,
    mergeable_state: "clean",
    merge_commit_sha: X,
    head: { sha: H, ref: "feature" },
    base: { ref: "main" },
    title: "ignored",
  };

  it("6 reads a PR's detail in one request", async () => {
    const { reader, requests } = github({ "/repos/example/app/pulls/7": detail });
    expect(await reader.pullDetail("example/app", 7, signal)).toEqual({
      number: 7,
      state: "open",
      merged: false,
      draft: false,
      baseRef: "main",
      headSha: H,
      mergeableState: "clean",
      mergeCommitSha: X,
    });
    expect(requests).toHaveLength(1);
  });

  it("6 a PR detail without a merge field is an error, not a default", async () => {
    const { merged: _merged, ...withoutMerged } = detail;
    for (const body of [withoutMerged, { ...detail, merge_commit_sha: "main" }]) {
      const { reader } = github({ "/repos/example/app/pulls/7": body });
      await expect(reader.pullDetail("example/app", 7, signal)).rejects.toThrow("unexpected shape");
    }
  });

  it("6 repair gate reads only the status of compare M...H", async () => {
    const { reader, requests } = github({
      [`/repos/example/app/compare/${M}...${H}`]: { status: "ahead" },
    });
    expect(await reader.compareStatus("example/app", M, H, signal)).toBe("ahead");
    expect(requests).toEqual([{ op: "compare", repo: "example/app", base: M, head: H }]);
    const odd = github({ [`/repos/example/app/compare/${M}...${H}`]: { status: "unknown" } });
    await expect(odd.reader.compareStatus("example/app", M, H, signal)).rejects.toThrow(
      "unexpected shape",
    );
  });

  it("7 keeps only merged PRs whose merge commit is the commit", async () => {
    const { reader, requests } = github({
      [`/repos/example/app/commits/${X}/pulls`]: [
        { number: 3, merged_at: "2026-12-08T10:00:00Z", merge_commit_sha: X },
        { number: 4, merged_at: null, merge_commit_sha: X },
        { number: 5, merged_at: "2026-12-08T10:00:00Z", merge_commit_sha: H },
      ],
    });
    expect(await reader.mergedPullsOf("example/app", X, signal)).toEqual([3]);
    expect(requests).toHaveLength(1);
  });

  it("reads a commit's parents in one request", async () => {
    const { reader, requests } = github({
      [`/repos/example/app/commits/${X}`]: { sha: X, parents: [M, H] },
    });
    expect(await reader.commitParents("example/app", X, signal)).toEqual([M, H]);
    expect(requests).toHaveLength(1);
    const other = github({ [`/repos/example/app/commits/${X}`]: { sha: M, parents: [] } });
    await expect(other.reader.commitParents("example/app", X, signal)).rejects.toThrow(
      `answered ${M}`,
    );
  });
});
