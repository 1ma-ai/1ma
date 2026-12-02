import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { prepareReview, removeReview } from "./review-host.js";

it("checks out the exact head and compares it with published main when local main is behind", async () => {
  const root = await mkdtemp(join(tmpdir(), "review-"));
  const attemptId = randomUUID();
  const expectedPath = join(tmpdir(), "1ma-superagent-review", attemptId);
  const git = (...args: string[]) =>
    promisify(execFile)(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd: root },
    );
  try {
    await git("init", "-b", "main", "origin");
    await git("-C", "origin", "commit", "--allow-empty", "-m", "base");
    await git("clone", "origin", "checkout");
    await writeFile(join(root, "origin", "prices"), "published");
    await git("-C", "origin", "add", ".");
    await git("-C", "origin", "commit", "-m", "prices");
    await git("-C", "origin", "switch", "-c", "topic");
    await writeFile(join(root, "origin", "app"), "changed");
    await git("-C", "origin", "add", ".");
    await git("-C", "origin", "commit", "-m", "app");
    const head = (await git("-C", "origin", "rev-parse", "HEAD")).stdout.trim();
    await git("-C", "origin", "update-ref", "refs/pull/1/head", head);
    const input = {
      attemptId,
      repoPath: join(root, "checkout"),
      pr: 1,
      head,
      ownerPaths: ["prices"],
    };
    const signal = new AbortController().signal;
    const work = await prepareReview(input, signal);
    expect.soft(work.path).toBe(expectedPath);
    expect(work.ownerNeeded).toBe(false);
    expect((await git("-C", work.path, "rev-parse", "HEAD")).stdout.trim()).toBe(head);
    expect((await git("-C", work.path, "branch", "--show-current")).stdout.trim()).toBe("");
    await removeReview(input, signal);
    await expect(access(work.path)).rejects.toMatchObject({ code: "ENOENT" });
    await prepareReview(input, signal);
    await rm(work.path, { recursive: true });
    await removeReview(input, signal);
    expect((await git("-C", "checkout", "worktree", "list")).stdout).not.toContain(input.attemptId);
    await removeReview(input, signal);
  } finally {
    await rm(expectedPath, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
