import { randomBytes } from "node:crypto";
import { link, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ID = /^[a-z0-9-]{1,64}$/;

export function releaseRoot(dataDir: string): string {
  return join(dataDir, "release");
}

export function attemptDir(dataDir: string, targetId: string, attemptId: string): string {
  if (!ID.test(targetId) || !ID.test(attemptId)) throw new Error("invalid release id");
  return join(releaseRoot(dataDir), targetId, attemptId);
}

export function errorCode(error: unknown): string | null {
  return error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : null;
}

export async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
  options: { exclusive?: boolean } = {},
): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  await writeFile(temp, JSON.stringify(value));
  if (options.exclusive) {
    try {
      await link(temp, path);
    } finally {
      await unlink(temp);
    }
  } else {
    await rename(temp, path);
  }
}
