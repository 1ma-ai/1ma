import { execFile } from "node:child_process";
import { lstat, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { Checkout } from "./host-contract.js";

const run = promisify(execFile);
const MAX_ENTRIES = 128;

export async function inspectCheckout(
  environmentPath: string,
  checkout: string,
  signal: AbortSignal,
): Promise<Checkout | null> {
  try {
    if (!isAbsolute(environmentPath)) return null;
    const root = await realpath(environmentPath);
    const cwd = await realpath(resolve(environmentPath, checkout));
    const offset = relative(root, cwd);
    if (offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset)) return null;
    // Avoid Git discovering a repository above the supplied folder.
    await lstat(join(cwd, ".git"));
    const git = async (...args: string[]) =>
      (
        await run("git", args, {
          cwd,
          signal,
          timeout: 3000,
          maxBuffer: 8192,
          env: {
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            GIT_TERMINAL_PROMPT: "0",
          },
        })
      ).stdout.trimEnd();
    if ((await realpath(await git("rev-parse", "--show-toplevel"))) !== cwd) return null;
    const origin = await git("config", "--local", "--get", "remote.origin.url");
    const ref = await git("symbolic-ref", "--quiet", "HEAD").catch(() => null);
    return {
      origin,
      branch: ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null,
    };
  } catch {
    return null;
  }
}

export async function checkoutOrigins(
  environmentPath: string,
  signal: AbortSignal,
): Promise<string[]> {
  if (!isAbsolute(environmentPath)) return [];
  const origins = new Set<string>();
  const collect = async (checkout: string) => {
    const found = await inspectCheckout(environmentPath, checkout, signal);
    if (found) origins.add(found.origin);
  };
  await collect(".");
  const dir = await opendir(environmentPath);
  let entries = 0;
  for await (const entry of dir) {
    signal.throwIfAborted();
    if (++entries > MAX_ENTRIES) break;
    if (entry.isDirectory() || entry.isSymbolicLink()) await collect(entry.name);
  }
  return [...origins];
}
