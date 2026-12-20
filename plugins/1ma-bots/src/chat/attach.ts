import { createHash } from "node:crypto";
import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { BotsError } from "../errors.js";

// A file a message brought from outside, fetched for its task.
export interface ChatFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
}

// A file uploaded into a task's project, as the task's message carries it.
export type TaskAttachment =
  | { type: "localImage"; path: string }
  | { type: "localFile"; path: string; name: string; mimeType?: string; sizeBytes: number };

const NAME_MAX = 120;

// A sender's file name and type reach the agent inside 1ma's own
// "[Attached file …]" line, so they keep to letters, digits and a few marks:
// never a path, a quote, a bracket or a line break.
export const safeName = (name: string) =>
  [
    ...name
      .replace(/[^\p{L}\p{M}\p{N} ._()+,=@#&-]/gu, " ")
      .replace(/\s+/gu, " ")
      .trim(),
  ]
    .slice(0, NAME_MAX)
    .join("")
    .trim() || "file";
const MIME_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/u;
export const safeType = (type: string | undefined, fallback: string) => {
  const lower = type?.toLowerCase();
  return lower !== undefined && MIME_TYPE.test(lower) ? lower : fallback;
};

// The image types a turn shows; bb refuses some others (HEIC).
const SHOWN_IMAGES: ReadonlySet<string> = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

export interface Uploaded {
  type: "localImage" | "localFile";
  path: string;
  name: string;
  mimeType?: string;
  sizeBytes: number;
}

export type Upload = (file: {
  bytes: Uint8Array<ArrayBuffer>;
  name: string;
  mimeType: string;
}) => Promise<Uploaded>;

// As long as an update can be tried again (a direct message stays a day).
export const UPLOAD_REUSE_MS = 24 * 60 * 60 * 1000;

// An update tried again (the task would not start, 1ma was away) uploads
// nothing twice: the same file into the same project reuses its first upload,
// so a retry never fills the disk with copies.
export function reusedUploads(now: () => number) {
  const kept = new Map<string, { at: number; uploaded: Promise<Uploaded> }>();
  return (projectId: string, upload: Upload): Upload =>
    async (file) => {
      const at = now();
      for (const [key, entry] of kept) {
        if (at - entry.at < UPLOAD_REUSE_MS) break;
        kept.delete(key);
      }
      const digest = createHash("sha256").update(file.bytes).digest("hex");
      const key = JSON.stringify([projectId, file.name, file.mimeType, digest]);
      const found = kept.get(key);
      if (found !== undefined) return found.uploaded;
      const uploaded = upload(file);
      kept.set(key, { at, uploaded });
      uploaded.catch(() => {
        if (kept.get(key)?.uploaded === uploaded) kept.delete(key);
      });
      return uploaded;
    };
}

// Files a message brought from outside become attachments of the task's
// message, as files added in 1ma do. An image type a turn cannot show goes
// as a plain file. 1ma refusing a file ends the update; a busy server
// (408, 429) or an outage is a passing failure, and the update is tried again.
export async function attachFiles(
  upload: Upload,
  files: readonly ChatFile[],
  refused: (name: string) => string,
): Promise<TaskAttachment[]> {
  const items: TaskAttachment[] = [];
  for (const file of files) {
    const shown = !file.mimeType.startsWith("image/") || SHOWN_IMAGES.has(file.mimeType);
    const uploaded = await upload({
      bytes: file.bytes,
      name: file.name,
      mimeType: shown ? file.mimeType : "application/octet-stream",
    }).catch((error: unknown) => {
      if (
        error instanceof experimental_BbHttpError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429
      )
        throw new BotsError("invalid", refused(file.name));
      throw error;
    });
    items.push(
      uploaded.type === "localImage"
        ? { type: "localImage", path: uploaded.path }
        : {
            type: "localFile",
            path: uploaded.path,
            name: uploaded.name,
            ...(uploaded.mimeType !== undefined && { mimeType: uploaded.mimeType }),
            sizeBytes: uploaded.sizeBytes,
          },
    );
  }
  return items;
}
