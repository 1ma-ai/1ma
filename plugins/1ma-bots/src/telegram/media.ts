// The files a message carries, fetched for its task. The choice of files and
// the 20 MB limit follow Orca's telegram-media.ts (MIT); the files go to 1ma
// as attachments of the task's message instead of a local folder.
import {
  TelegramApiError,
  type TelegramApi,
  type TelegramFile,
  type TelegramMessage,
  type TelegramPhotoSize,
} from "./api.js";

// Telegram lets bots download files up to 20 MB.
export const FILE_MAX_BYTES = 20 * 1024 * 1024;
const NAME_MAX = 120;
export const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

const area = (size: TelegramPhotoSize) => size.file_size ?? size.width * size.height;
const smallest = (sizes: readonly TelegramPhotoSize[]) =>
  sizes.reduce((best, size) => (area(size) < area(best) ? size : best));

export interface InboundFile {
  name: string;
  mimeType: string;
  bytes: Uint8Array<ArrayBuffer>;
  voice: boolean;
}

// What happened to one file: attached, or why not.
export type FileNote =
  | { kind: "attached"; file: InboundFile }
  | { kind: "too_large"; name: string }
  | { kind: "failed"; name: string };

interface Candidate {
  fileId: string;
  size: number | undefined;
  name: string;
  mimeType: string;
  voice: boolean;
}

// A sender's file name is one plain line, never a path.
const safeName = (name: string) =>
  [...name]
    .map((c) => (c.charCodeAt(0) < 32 || "\u007f\u2028\u2029/\\".includes(c) ? " " : c))
    .join("")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, NAME_MAX) || "file";

export function candidatesOf(message: TelegramMessage): Candidate[] {
  const id = message.message_id;
  const out: Candidate[] = [];
  if (message.photo !== undefined && message.photo.length > 0) {
    // The largest size a model takes as an image (5 MB); the smallest when none is.
    const fitting = message.photo.filter((size) => (size.file_size ?? 0) <= PHOTO_MAX_BYTES);
    const sizes = fitting.length > 0 ? fitting : [smallest(message.photo)];
    const largest = sizes.reduce((best, size) => (area(size) >= area(best) ? size : best));
    out.push({
      fileId: largest.file_id,
      size: largest.file_size,
      name: `photo-${id}.jpg`,
      mimeType: "image/jpeg",
      voice: false,
    });
  }
  const { document, voice, audio, video, video_note: note } = message;
  if (document !== undefined)
    out.push({
      fileId: document.file_id,
      size: document.file_size,
      name: safeName(document.file_name ?? `file-${id}`),
      mimeType: document.mime_type ?? "application/octet-stream",
      voice: false,
    });
  if (voice !== undefined)
    out.push({
      fileId: voice.file_id,
      size: voice.file_size,
      name: `voice-${id}.ogg`,
      mimeType: voice.mime_type ?? "audio/ogg",
      voice: true,
    });
  if (audio !== undefined)
    out.push({
      fileId: audio.file_id,
      size: audio.file_size,
      name: safeName(audio.file_name ?? `audio-${id}.mp3`),
      mimeType: audio.mime_type ?? "audio/mpeg",
      voice: false,
    });
  if (video !== undefined)
    out.push({
      fileId: video.file_id,
      size: video.file_size,
      name: safeName(video.file_name ?? `video-${id}.mp4`),
      // A video never reaches the model as an image because of the type its sender set.
      mimeType: video.mime_type?.startsWith("video/") === true ? video.mime_type : "video/mp4",
      voice: false,
    });
  if (note !== undefined)
    out.push({
      fileId: note.file_id,
      size: note.file_size,
      name: `video-note-${id}.mp4`,
      mimeType: "video/mp4",
      voice: false,
    });
  return out;
}

export const carriesFiles = (message: TelegramMessage) => candidatesOf(message).length > 0;

const tooLarge = (error: unknown) =>
  error instanceof TelegramApiError && error.status === 400 && /too big/iu.test(error.message);
// Telegram refusing this file for good; a passing failure is thrown on, so
// the update is tried again.
const refused = (error: unknown) =>
  error instanceof TelegramApiError &&
  error.status !== null &&
  error.status >= 400 &&
  error.status < 500 &&
  error.status !== 429;

export async function fetchFiles(
  api: TelegramApi,
  messages: readonly TelegramMessage[],
): Promise<FileNote[]> {
  const notes: FileNote[] = [];
  for (const candidate of messages.flatMap(candidatesOf)) {
    const { name } = candidate;
    if (candidate.size !== undefined && candidate.size > FILE_MAX_BYTES) {
      notes.push({ kind: "too_large", name });
      continue;
    }
    try {
      const file = await api.call<TelegramFile>("getFile", { file_id: candidate.fileId });
      if (file.file_size !== undefined && file.file_size > FILE_MAX_BYTES) {
        notes.push({ kind: "too_large", name });
        continue;
      }
      if (file.file_path === undefined) {
        notes.push({ kind: "failed", name });
        continue;
      }
      const bytes = await api.download(file.file_path, FILE_MAX_BYTES);
      notes.push({
        kind: "attached",
        file: { name, mimeType: candidate.mimeType, bytes, voice: candidate.voice },
      });
    } catch (error) {
      if (tooLarge(error)) notes.push({ kind: "too_large", name });
      else if (refused(error)) notes.push({ kind: "failed", name });
      else throw error;
    }
  }
  return notes;
}
