import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, matchesGlob } from "node:path";
import { tmpdir } from "node:os";
import { mkdir, realpath } from "node:fs/promises";
import type { z } from "zod";
import type { reviewContract } from "./review-contract.js";
import { trailerFamilies } from "./families.js";

const exec = promisify(execFile);
export function ownerPathChanged(status: string, globs: string[]) {
  const fields = status.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const kind = fields[i++];
    const paths = fields.slice(i, i + (kind?.startsWith("R") || kind?.startsWith("C") ? 2 : 1));
    if (paths.some((path) => globs.some((glob) => matchesGlob(path, glob)))) return true;
    i += paths.length;
  }
  return false;
}
export const TRAILER_FORMAT = "--format=%(trailers:key=Co-authored-by,valueonly)";
export function coAuthors(log: string) {
  return [...new Set(log.split("\n").map((line) => line.trim()))].filter((line) => line.length > 0);
}
type Location = z.infer<typeof reviewContract.removeReview.input>;
function git(repo: string, args: string[], signal: AbortSignal) {
  return exec("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], {
    signal,
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
}
export async function prepareReview(
  input: z.infer<typeof reviewContract.prepareReview.input>,
  signal: AbortSignal,
) {
  const parent = join(await realpath(tmpdir()), "1ma-superagent-review");
  const path = join(parent, input.attemptId);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await git(
    input.repoPath,
    [
      "fetch",
      "--no-tags",
      "origin",
      "+refs/heads/main:refs/remotes/origin/main",
      `refs/pull/${input.pr}/head`,
    ],
    signal,
  );
  const { stdout } = await git(
    input.repoPath,
    ["diff", "--name-status", "-z", "-M", `refs/remotes/origin/main...${input.head}`, "--"],
    signal,
  );
  const log = await git(
    input.repoPath,
    ["log", TRAILER_FORMAT, `refs/remotes/origin/main..${input.head}`, "--"],
    signal,
  );
  await git(input.repoPath, ["worktree", "add", "--detach", path, input.head], signal);
  return {
    path,
    ownerNeeded: ownerPathChanged(stdout, input.ownerPaths),
    families: trailerFamilies(coAuthors(log.stdout)),
  };
}
export async function removeReview(input: Location, signal: AbortSignal) {
  const path = join(await realpath(tmpdir()), "1ma-superagent-review", input.attemptId);
  const { stdout } = await git(input.repoPath, ["worktree", "list", "--porcelain", "-z"], signal);
  if (stdout.split("\0").includes(`worktree ${path}`))
    await git(input.repoPath, ["worktree", "remove", "--force", path], signal);
  return null;
}
