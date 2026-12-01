import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { memoryHostContract, type MemoryReading } from "./contract.js";
import {
  OUTER_STATUS_PATH,
  outerBudget,
  readMemory,
  type ReadFile,
  type ReadOptionalFile,
} from "./memory.js";

export const MAX_FILE_BYTES = 64 * 1024;

/** The whole file, or null when it is over the bound; throws when it cannot be opened or read. */
async function readBounded(path: string, maxBytes: number): Promise<string | null> {
  const file = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) return buffer.toString("utf8", 0, length);
      length += bytesRead;
      if (length > maxBytes) return null;
    }
  } finally {
    await file.close();
  }
}

export const readKernelFile: ReadFile = async (path, maxBytes = MAX_FILE_BYTES) => {
  try {
    return await readBounded(path, maxBytes);
  } catch {
    return null;
  }
};

export const readOptionalFile: ReadOptionalFile = async (path, maxBytes = MAX_FILE_BYTES) => {
  try {
    return await readBounded(path, maxBytes);
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? undefined : null;
  }
};

/** Where the outer budget file is read from, and the wall clock its age is judged by. */
export interface OuterStatusSource {
  read(): Promise<string | null | undefined>;
  now(): number;
}

export function createHostEntry(
  read: ReadFile,
  platform: NodeJS.Platform,
  outer: OuterStatusSource,
) {
  async function readLinux(): Promise<MemoryReading> {
    const [kernel, status] = await Promise.all([readMemory(read), outer.read()]);
    return { ...kernel, outer: outerBudget(status, outer.now()) };
  }
  return experimental_defineHostEntry({
    contract: memoryHostContract,
    handlers: {
      readMemory: async (): Promise<MemoryReading> =>
        platform === "linux" ? readLinux() : { supported: false },
    },
  });
}

export default createHostEntry(readKernelFile, process.platform, {
  read: () => readOptionalFile(join(homedir(), ...OUTER_STATUS_PATH)),
  now: () => Date.now(),
});
