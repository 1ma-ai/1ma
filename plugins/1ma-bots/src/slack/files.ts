// The files a Slack message carries, fetched for its task as in Telegram:
// files.info first, then the file's private download address with the bot
// token (t3code's Slack adapter, MIT), checked by the size Slack gave.
import { safeName, safeType, type ChatFile } from "../chat/attach.js";
import { REVOKED, SlackApiError, type SlackApi } from "./client.js";

// Under 1ma's 35 MB upload limit.
export const FILE_MAX_BYTES = 30 * 1024 * 1024;
const FILE_ID = /^F[A-Z0-9]{2,30}$/u;

export interface SlackFileRef {
  id: string;
  name: string;
}

// What happened to one file: attached, or why not. A voice clip (recorded in
// Slack, or any audio file) also goes to 1ma's voice service.
export type FileNote =
  | { kind: "attached"; file: ChatFile; voice: boolean }
  | { kind: "too_large"; name: string }
  | { kind: "failed"; name: string };

const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;
const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);

// The files of a message event (`files[]` of a file_share or a mention).
export const filesOf = (event: unknown): SlackFileRef[] => {
  const files = field(event, "files");
  if (!Array.isArray(files)) return [];
  return files.flatMap((file: unknown) => {
    const id = textOf(field(file, "id"));
    if (id === undefined || !FILE_ID.test(id)) return [];
    return [{ id, name: safeName(textOf(field(file, "name")) ?? `file-${id}`) }];
  });
};

// Slack refusing this file for good. A revoked token and a passing failure
// are thrown on: the first stops the app, the second retries the event.
export const refused = (error: unknown) =>
  error instanceof SlackApiError &&
  !error.passing &&
  (error.code === null || !REVOKED.has(error.code));

const fetchOne = async (
  api: SlackApi,
  guard: <T>(work: () => Promise<T>) => Promise<T>,
  ref: SlackFileRef,
): Promise<FileNote> => {
  const failed = { kind: "failed", name: ref.name } as const;
  try {
    const info = field(await guard(() => api.call("files.info", { file: ref.id })), "file");
    const name = safeName(textOf(field(info, "name")) ?? ref.name);
    const size = field(info, "size");
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
      return { kind: "failed", name };
    if (size > FILE_MAX_BYTES) return { kind: "too_large", name };
    const url = textOf(field(info, "url_private_download")) ?? textOf(field(info, "url_private"));
    if (url === undefined) return { kind: "failed", name };
    const bytes = await guard(() => api.download(url, FILE_MAX_BYTES));
    if (bytes === "too_large") return { kind: "too_large", name };
    if (bytes.byteLength !== size) return { kind: "failed", name };
    // The type without its parameters ("audio/webm; codecs=opus"), which stay out.
    const type = textOf(field(info, "mimetype"))?.split(";")[0]?.trim();
    const mimeType = safeType(type, "application/octet-stream");
    const voice = field(info, "subtype") === "slack_audio" || mimeType.startsWith("audio/");
    return { kind: "attached", file: { name, mimeType, bytes }, voice };
  } catch (error) {
    if (refused(error)) return failed;
    throw error;
  }
};

export async function fetchFiles(
  api: SlackApi,
  guard: <T>(work: () => Promise<T>) => Promise<T>,
  refs: readonly SlackFileRef[],
): Promise<FileNote[]> {
  const notes: FileNote[] = [];
  for (const ref of refs) notes.push(await fetchOne(api, guard, ref));
  return notes;
}
