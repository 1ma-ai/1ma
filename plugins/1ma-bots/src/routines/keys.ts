import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROUTINE_ID = /^rtn_[0-9a-f]{16}$/u;
const KEY_ID = /^[0-9a-f]{16}$/u;

// The file a routine's signature points to. Keys stored before key ids have
// the routine id alone as their name.
export const keyFileName = (routineId: string, keyId: string | undefined) =>
  keyId === undefined ? routineId : `${routineId}.${keyId}`;

// Signing keys of event routines, one file per key readable by the plugin
// alone, as bb keeps secret settings; never in the database or a task. A new
// key goes into a file of its own and takes effect when the routine's
// signature names it, so a change the database refuses leaves the old key on.
export function routineKeys(directory: () => string) {
  const folder = () => {
    const path = join(directory(), "routine-keys");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return path;
  };
  const fileOf = (routineId: string, keyId: string | undefined) => {
    if (!ROUTINE_ID.test(routineId)) throw new Error(`not a routine id: ${routineId}`);
    if (keyId !== undefined && !KEY_ID.test(keyId)) throw new Error(`not a key id: ${keyId}`);
    return join(folder(), keyFileName(routineId, keyId));
  };
  return {
    // A Standard Webhooks key: whsec_ and 32 random bytes in base64.
    make: () => `whsec_${randomBytes(32).toString("base64")}`,
    // Stores the key under a new id and returns the id.
    write(routineId: string, key: string): string {
      const keyId = randomBytes(8).toString("hex");
      const file = fileOf(routineId, keyId);
      const written = `${file}.tmp`;
      writeFileSync(written, key, { mode: 0o600 });
      renameSync(written, file);
      return keyId;
    },
    read(routineId: string, keyId: string | undefined): string | null {
      try {
        return readFileSync(fileOf(routineId, keyId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      }
    },
    remove(routineId: string, keyId: string | undefined) {
      rmSync(fileOf(routineId, keyId), { force: true });
    },
    // Removes every key file no routine's signature names.
    keepOnly(kept: ReadonlySet<string>) {
      const path = folder();
      for (const name of readdirSync(path))
        if (!kept.has(name)) rmSync(join(path, name), { force: true });
    },
  };
}

export type RoutineKeys = ReturnType<typeof routineKeys>;
