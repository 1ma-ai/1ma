import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROUTINE_ID = /^rtn_[0-9a-f]{16}$/u;

// Signing keys of event routines, one file per routine readable by the plugin
// alone, as bb keeps secret settings; never in the database or a task.
export function routineKeys(directory: () => string) {
  const folder = () => {
    const path = join(directory(), "routine-keys");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  };
  const fileOf = (routineId: string) => {
    if (!ROUTINE_ID.test(routineId)) throw new Error(`not a routine id: ${routineId}`);
    return join(folder(), routineId);
  };
  return {
    // A Standard Webhooks key: whsec_ and 32 random bytes in base64.
    make: () => `whsec_${randomBytes(32).toString("base64")}`,
    write(routineId: string, key: string) {
      const file = fileOf(routineId);
      const written = `${file}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(written, key, { mode: 0o600 });
      renameSync(written, file);
    },
    read(routineId: string): string | null {
      try {
        return readFileSync(fileOf(routineId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    remove(routineId: string) {
      rmSync(fileOf(routineId), { force: true });
    },
    // Removes every key no routine in `kept` signs with.
    keepOnly(kept: ReadonlySet<string>) {
      const path = folder();
      for (const name of readdirSync(path))
        if (!kept.has(name)) rmSync(join(path, name), { force: true });
    },
  };
}

export type RoutineKeys = ReturnType<typeof routineKeys>;
