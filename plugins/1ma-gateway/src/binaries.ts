import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

export interface Binary {
  name: string;
  version: string;
  url: string;
  sha256: string;
  /** The file inside the release archive. */
  member: string;
}

// Official GitHub release assets, linux amd64. A new version is a code change
// with the new hash.
export const FRPC: Binary = {
  name: "frpc",
  version: "0.72.0",
  url: "https://github.com/fatedier/frp/releases/download/v0.72.0/frp_0.72.0_linux_amd64.tar.gz",
  sha256: "daf719b32ca2778770bb92955e231a07414d754378b9af328aa2642862479804",
  member: "frp_0.72.0_linux_amd64/frpc",
};

export const CADDY: Binary = {
  name: "caddy",
  version: "2.11.9",
  url: "https://github.com/caddyserver/caddy/releases/download/v2.11.9/caddy_2.11.9_linux_amd64.tar.gz",
  sha256: "5b8cb7faf8726a2028ad96a66e54e6e81e8f361bc6175e5d22bbd997cc5177fb",
  member: "caddy",
};

export const binaryPath = (folder: string, binary: Binary) =>
  join(folder, "bin", `${binary.name}-${binary.version}`);

export type Download = (url: string, signal: AbortSignal) => Promise<Uint8Array>;

export const download: Download = async (url, signal) => {
  const response = await fetch(url, { signal, redirect: "follow" });
  if (!response.ok) throw new Error(`download of ${url} failed: ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
};

const run = promisify(execFile);

/**
 * The path of the pinned binary in the plugin's folder, downloaded first when
 * missing. An archive whose hash differs is refused and nothing is unpacked.
 */
export async function ensureBinary(
  folder: string,
  binary: Binary,
  signal: AbortSignal,
  get: Download = download,
): Promise<string> {
  const target = binaryPath(folder, binary);
  if (existsSync(target)) return target;
  const bytes = await get(binary.url, signal);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== binary.sha256)
    throw new Error(
      `${binary.name} ${binary.version}: archive hash ${actual}, expected ${binary.sha256}`,
    );
  mkdirSync(join(folder, "bin"), { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(folder, "bin", ".unpack-"));
  try {
    const archive = join(work, "archive.tar.gz");
    writeFileSync(archive, bytes, { mode: 0o600 });
    await run("tar", ["-xzf", archive, "-C", work, "--no-same-owner", binary.member], { signal });
    const unpacked = join(work, binary.member);
    chmodSync(unpacked, 0o700);
    renameSync(unpacked, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return target;
}
