import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { inspectCheckout, checkoutOrigins } from "./host-checkouts.js";

let temp: string, root: string, app: string;
const signal = new AbortController().signal;
const origin = "https://github.com/example/app";
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "superagent-"));
  root = join(temp, "folder");
  app = join(root, "app");
  await mkdir(join(app, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: app });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", origin);
  git(
    "-c",
    "user.name=Example",
    "-c",
    "user.email=example@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "initial",
    "--allow-empty",
  );
  git("worktree", "add", "-qb", "feature", join(root, "feature"));
  git("worktree", "add", "-q", "--detach", join(root, "detached"));
  git("worktree", "add", "-qb", "outside", join(temp, "outside"));
  await symlink(join(temp, "outside"), join(root, "escape"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));
it.each([
  ["app", "main"],
  ["feature", "feature"],
  ["detached", null],
])("reads %s at its top level", async (checkout, branch) => {
  expect(await inspectCheckout(root, checkout!, signal)).toEqual({ origin, branch });
});
it.each([".", "app/src", "../outside", "escape"])("refuses %s", async (checkout) => {
  expect(await inspectCheckout(root, checkout, signal)).toBeNull();
});
it("discovers distinct origins in the folder and at the root", async () => {
  expect(await checkoutOrigins(root, signal)).toEqual([origin]);
  expect(await checkoutOrigins(app, signal)).toEqual([origin]);
});
