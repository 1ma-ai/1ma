import { createHash } from "node:crypto";
import { readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const json = (file) => JSON.parse(readFileSync(file, "utf8"));
export const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function inventory(root) {
  const files = {};
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      const key = relative(root, file);
      if (key === "manifest.json") continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile())
        files[key] = {
          sha256: digest(readFileSync(file)),
          executable: Boolean(statSync(file).mode & 0o111),
        };
      else if (entry.isSymbolicLink()) {
        const link = readlinkSync(file);
        const target = relative(root, resolve(dir, link));
        if (isAbsolute(link) || target === ".." || target.startsWith("../"))
          throw new Error("external link: " + key);
        files[key] = { link, sha256: digest(link) };
      } else throw new Error("unsupported entry: " + key);
    }
  }
  walk(root);
  return files;
}

export function verify(root, manifest, source) {
  if (manifest.source !== source) throw new Error("wrong source revision");
  if (!isDeepStrictEqual(manifest.files, inventory(root)))
    throw new Error("file inventory mismatch");
}

if (import.meta.main)
  verify(import.meta.dirname, json(join(import.meta.dirname, "manifest.json")), process.argv[2]);
