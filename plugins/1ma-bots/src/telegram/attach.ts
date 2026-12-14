import { experimental_BbHttpError } from "@get-bb/plugin-sdk";
import { telegramAgentText } from "../../strings.js";
import { BotsError } from "../errors.js";
import type { InboundFile } from "./media.js";
import type { TaskAttachment } from "./service.js";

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

// Files a message brought from outside become attachments of the task's
// message, as files added in 1ma do. An image type a turn cannot show goes
// as a plain file. 1ma refusing a file ends the update; a busy server
// (408, 429) or an outage is a passing failure, and the update is tried again.
export async function attachFiles(
  upload: Upload,
  files: readonly InboundFile[],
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
        throw new BotsError("invalid", telegramAgentText.fileRefused(file.name));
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
