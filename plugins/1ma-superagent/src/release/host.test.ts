import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReleaseCommandState, ReleaseStartCommandInput } from "../host-contract.js";
import { releaseCommandStatus, releaseStartCommand } from "./host-command.js";
import {
  releaseCleanup,
  releasePrepare,
  releasePush,
  releaseReadRemote,
  releaseRevertCommit,
} from "./host-git.js";

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const signal = new AbortController().signal;
let temp: string;
let remote: string;
let work: string;
let repo: string;
let dataDir: string;
let base: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function identity(cwd: string): void {
  git(cwd, "config", "user.name", "Example");
  git(cwd, "config", "user.email", "example@example.com");
  git(cwd, "config", "commit.gpgsign", "false");
}

async function commitOn(branch: string, file: string, content: string): Promise<string> {
  git(work, "checkout", "-q", "-B", branch, base);
  await writeFile(join(work, file), content);
  git(work, "add", file);
  git(work, "commit", "-qm", `${branch} changes ${file}`);
  git(work, "push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
  return git(work, "rev-parse", "HEAD");
}

async function waitFor(
  read: () => Promise<ReleaseCommandState>,
  done: (state: ReleaseCommandState) => boolean,
): Promise<ReleaseCommandState> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const state = await read();
    if (done(state)) return state;
    if (Date.now() > deadline) throw new Error(`still ${state.status}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "superagent-release-"));
  remote = join(temp, "remote.git");
  work = join(temp, "work");
  repo = join(temp, "repo");
  dataDir = join(temp, "data");
  git(temp, "init", "-q", "--bare", "-b", "main", remote);
  git(temp, "clone", "-q", remote, work);
  identity(work);
  await writeFile(join(work, "base.txt"), "base\n");
  git(work, "add", "base.txt");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "HEAD:refs/heads/main");
  base = git(work, "rev-parse", "HEAD");
  git(temp, "clone", "-q", remote, repo);
  identity(repo);
});

afterEach(() => rm(temp, { recursive: true, force: true }));

function prepareInput(heads: { pr: number; sha: string }[], attemptId = "a1") {
  return { targetId: "app", attemptId, repoPath: repo, remote: "origin", baseSha: base, heads };
}

describe("releasePrepare", () => {
  it("merges two heads onto the base in order", async () => {
    const one = await commitOn("one", "one.txt", "one\n");
    const two = await commitOn("two", "two.txt", "two\n");
    const result = await releasePrepare(
      dataDir,
      prepareInput([
        { pr: 1, sha: one },
        { pr: 2, sha: two },
      ]),
      signal,
    );
    expect(result).toMatchObject({ merged: [1, 2], conflicts: [] });
    const tree = result.worktree;
    expect(git(tree, "rev-parse", "HEAD")).toBe(result.candidateSha);
    expect(git(tree, "rev-parse", "HEAD^2")).toBe(two);
    expect(git(tree, "rev-parse", "HEAD^1^2")).toBe(one);
    expect(git(tree, "rev-parse", "HEAD^1^1")).toBe(base);
    expect(git(tree, "status", "--porcelain")).toBe("");
  });

  it("skips a conflicting head and merges the next one onto the tree before it", async () => {
    const one = await commitOn("one", "base.txt", "one\n");
    const two = await commitOn("two", "base.txt", "two\n");
    const three = await commitOn("three", "three.txt", "three\n");
    const result = await releasePrepare(
      dataDir,
      prepareInput([
        { pr: 1, sha: one },
        { pr: 2, sha: two },
        { pr: 3, sha: three },
      ]),
      signal,
    );
    expect(result).toMatchObject({ merged: [1, 3], conflicts: [2] });
    const tree = result.worktree;
    expect(git(tree, "show", `${result.candidateSha}:base.txt`)).toBe("one");
    expect(git(tree, "show", `${result.candidateSha}:three.txt`)).toBe("three");
    expect(git(tree, "rev-parse", "HEAD^2")).toBe(three);
    expect(git(tree, "rev-parse", "HEAD^1^2")).toBe(one);
    expect(git(tree, "status", "--porcelain")).toBe("");
  });

  it("returns the recorded result for the same attempt and refuses changed inputs", async () => {
    const one = await commitOn("one", "one.txt", "one\n");
    const two = await commitOn("two", "two.txt", "two\n");
    const first = await releasePrepare(dataDir, prepareInput([{ pr: 1, sha: one }]), signal);
    git(first.worktree, "reset", "-q", "--hard", base);
    expect(await releasePrepare(dataDir, prepareInput([{ pr: 1, sha: one }]), signal)).toEqual(
      first,
    );
    await expect(
      releasePrepare(dataDir, prepareInput([{ pr: 2, sha: two }]), signal),
    ).rejects.toThrow(/different inputs/);
  });

  it("removes the worktree and the attempt directory on cleanup", async () => {
    const one = await commitOn("one", "one.txt", "one\n");
    const result = await releasePrepare(dataDir, prepareInput([{ pr: 1, sha: one }]), signal);
    await releaseCleanup(dataDir, { targetId: "app", attemptId: "a1", repoPath: repo }, signal);
    expect(existsSync(join(dataDir, "release", "app", "a1"))).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain(result.worktree);
  });
});

describe("push and revert", () => {
  async function candidate(): Promise<string> {
    const one = await commitOn("one", "one.txt", "one\n");
    return (await releasePrepare(dataDir, prepareInput([{ pr: 1, sha: one }]), signal))
      .candidateSha;
  }

  const target = () => ({ repoPath: repo, remote: "origin", branch: "main" });

  it("advances the remote branch from the exact old commit", async () => {
    const sha = await candidate();
    expect(await releaseReadRemote(target(), signal)).toEqual({ sha: base });
    const result = await releasePush({ ...target(), expectedOldSha: base, newSha: sha }, signal);
    expect(result.status).toBe("pushed");
    expect(await releaseReadRemote(target(), signal)).toEqual({ sha });
  });

  it("is rejected when the remote branch moved", async () => {
    const sha = await candidate();
    const moved = await commitOn("main", "other.txt", "other\n");
    const result = await releasePush({ ...target(), expectedOldSha: base, newSha: sha }, signal);
    expect(result.status).toBe("rejected");
    expect(await releaseReadRemote(target(), signal)).toEqual({ sha: moved });
  });

  it("refuses a commit that does not descend from the expected one", async () => {
    const sha = await candidate();
    git(repo, "push", "-q", "origin", `${sha}:refs/heads/main`);
    const result = await releasePush({ ...target(), expectedOldSha: sha, newSha: base }, signal);
    expect(result).toMatchObject({ status: "error", message: expect.stringMatching(/descend/) });
    expect(await releaseReadRemote(target(), signal)).toEqual({ sha });
  });

  it("makes a revert commit on top of the current one with the published tree", async () => {
    const sha = await candidate();
    const input = {
      targetId: "app",
      attemptId: "a1",
      repoPath: repo,
      remote: "origin",
      currentSha: sha,
      publishedSha: base,
    };
    const { revertSha } = await releaseRevertCommit(dataDir, input, signal);
    expect(git(repo, "rev-parse", `${revertSha}^{tree}`)).toBe(
      git(repo, "rev-parse", `${base}^{tree}`),
    );
    expect(git(repo, "rev-parse", `${revertSha}^`)).toBe(sha);
    expect(git(repo, "log", "-1", "--format=%s", revertSha)).toBe("Revert release a1");
    expect(await releaseRevertCommit(dataDir, input, signal)).toEqual({ revertSha });
  });
});

describe("detached commands", () => {
  function command(script: string, overrides: Partial<ReleaseStartCommandInput> = {}) {
    return {
      targetId: "app",
      attemptId: "a1",
      step: "verify" as const,
      cwd: temp,
      argv: [process.execPath, "-e", script],
      env: { RELEASE_MARK: join(temp, "mark") },
      timeoutMs: 60_000,
      ...overrides,
    };
  }
  const status =
    (step: "verify" | "deploy" = "verify") =>
    () =>
      releaseCommandStatus(dataDir, { targetId: "app", attemptId: "a1", step });

  it.each(["verify.pid", "verify.result.json"])("reports an empty %s as lost", async (name) => {
    const dir = join(dataDir, "release", "app", "a1");
    await mkdir(dir, { recursive: true });
    const path = join(dir, name);
    await writeFile(path, "");
    expect((await releaseStartCommand(dataDir, command(""))).status).toBe("lost");
    expect(await readFile(path, "utf8")).toBe("");
  });

  it("writes the result after the starting call is gone", async () => {
    const starting = releaseStartCommand(
      dataDir,
      command(
        `setTimeout(() => { process.stdout.write("\\u001b[31mred\\u001b[0m\\u0007 done\\n"); process.exit(3); }, 300);`,
      ),
    );
    const state = await waitFor(status(), (value) => value.status === "finished");
    expect(state).toEqual({ status: "finished", exitCode: 3, signal: null, tail: "red done\n" });
    expect(existsSync(join(dataDir, "release", "app", "a1", "verify.pid"))).toBe(true);
    await starting;
  });

  it("does not start a second process for the same step", async () => {
    const script = `require("fs").appendFileSync(process.env.RELEASE_MARK, "run\\n"); setTimeout(() => {}, 800);`;
    const first = await releaseStartCommand(dataDir, command(script));
    expect(first.status).toBe("running");
    expect((await releaseStartCommand(dataDir, command(script))).status).toBe("running");
    await waitFor(status(), (value) => value.status === "finished");
    expect(await releaseStartCommand(dataDir, command(script))).toMatchObject({
      status: "finished",
      exitCode: 0,
    });
    expect(await readFile(join(temp, "mark"), "utf8")).toBe("run\n");
  });

  it("kills the process group on timeout and records it", async () => {
    const script = `require("fs").writeFileSync(process.env.RELEASE_MARK, String(process.pid)); setInterval(() => {}, 1000);`;
    await releaseStartCommand(dataDir, command(script, { step: "deploy", timeoutMs: 500 }));
    const state = await waitFor(status("deploy"), (value) => value.status === "finished");
    expect(state).toMatchObject({ status: "finished", signal: "timeout" });
    const pid = Number(await readFile(join(temp, "mark"), "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  it("reports a process that vanished without a result as lost", async () => {
    await releaseStartCommand(dataDir, command("setTimeout(() => {}, 10)"));
    await waitFor(status(), (value) => value.status === "finished");
    const dir = join(dataDir, "release", "app", "a1");
    await rm(join(dir, "verify.result.json"));
    expect((await status()()).status).toBe("lost");
    expect(
      (await releaseCommandStatus(dataDir, { targetId: "app", attemptId: "a1", step: "deployed" }))
        .status,
    ).toBe("absent");
  });
});
