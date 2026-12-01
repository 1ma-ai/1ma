import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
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
  git("remote", "set-url", "--add", "origin", "https://github.com/example/mirror");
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

it("refuses an in-environment .git file that points to an external Git directory", async () => {
  const external = join(temp, "external");
  await mkdir(external);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: external });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: external });
  const checkout = join(root, "borrowed");
  await mkdir(checkout);
  await writeFile(join(checkout, ".git"), `gitdir: ${join(external, ".git")}\n`);
  expect(await inspectCheckout(root, "borrowed", signal)).toBeNull();
});

it("keeps the trailing space in an external Git directory's path", async () => {
  const external = `${root} `;
  const fixture = join(temp, "trailing-space");
  await mkdir(fixture);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: fixture });
  execFileSync("git", ["remote", "add", "origin", origin], { cwd: fixture });
  await rename(join(fixture, ".git"), external);
  const checkout = join(root, "borrowed-space");
  await mkdir(checkout);
  await writeFile(join(checkout, ".git"), `gitdir: ${external}\n`);
  expect(await inspectCheckout(root, "borrowed-space", signal)).toBeNull();
});

it("refuses a checkout with an internal Git directory and external common directory", async () => {
  const environment = join(temp, "isolated");
  const checkout = join(environment, "linked");
  const gitDir = join(checkout, ".git");
  await mkdir(gitDir, { recursive: true });
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  await writeFile(join(gitDir, "commondir"), `${join(app, ".git")}\n`);
  expect(await inspectCheckout(environment, "linked", signal)).toBeNull();
});
