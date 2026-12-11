import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { binaryPath, ensureBinary, type Binary } from "./binaries.js";

function archive(): { bytes: Uint8Array; sha256: string } {
  const source = mkdtempSync(join(tmpdir(), "release-"));
  mkdirSync(join(source, "tool_1.0"));
  writeFileSync(join(source, "tool_1.0", "tool"), "#!/bin/sh\necho tool\n");
  writeFileSync(join(source, "tool_1.0", "LICENSE"), "text");
  const bytes = new Uint8Array(execFileSync("tar", ["-czf", "-", "-C", source, "tool_1.0"]));
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

const tool = (sha256: string): Binary => ({
  name: "tool",
  version: "1.0",
  url: "https://example.invalid/tool.tar.gz",
  sha256,
  member: "tool_1.0/tool",
});

it("unpacks only the pinned member of an archive with the pinned hash", async () => {
  const { bytes, sha256 } = archive();
  const folder = mkdtempSync(join(tmpdir(), "plugin-"));
  const get = vi.fn(async () => bytes);
  const path = await ensureBinary(folder, tool(sha256), AbortSignal.timeout(10_000), get);
  expect(path).toBe(binaryPath(folder, tool(sha256)));
  expect(readFileSync(path, "utf8")).toContain("echo tool");
  expect(statSync(path).mode & 0o777).toBe(0o700);
  expect(readdirSync(join(folder, "bin"))).toEqual(["tool-1.0"]);

  await ensureBinary(folder, tool(sha256), AbortSignal.timeout(10_000), get);
  expect(get).toHaveBeenCalledTimes(1);
});

it("refuses an archive whose hash differs and unpacks nothing", async () => {
  const { bytes } = archive();
  const folder = mkdtempSync(join(tmpdir(), "plugin-"));
  const pinned = tool("0".repeat(64));
  await expect(
    ensureBinary(folder, pinned, AbortSignal.timeout(10_000), async () => bytes),
  ).rejects.toThrow(/archive hash/u);
  expect(existsSync(binaryPath(folder, pinned))).toBe(false);
  expect(existsSync(join(folder, "bin"))).toBe(false);
});
