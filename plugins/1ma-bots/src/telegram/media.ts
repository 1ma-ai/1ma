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

const area = (size: TelegramPhotoSize) => size.width * size.height;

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

// One file a message carries; a photo comes in sizes, tried largest first.
interface Candidate {
  options: { fileId: string; size: number | undefined }[];
  maxBytes: number;
  name: string;
  mimeType: string;
  voice: boolean;
}

// A sender's file name and type reach the agent inside 1ma's own
// "[Attached file …]" line, so they keep to letters, digits and a few marks:
// never a path, a quote, a bracket or a line break.
const safeName = (name: string) =>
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
const safeType = (type: string | undefined, fallback: string) => {
  const lower = type?.toLowerCase();
  return lower !== undefined && MIME_TYPE.test(lower) ? lower : fallback;
};

const one = (file: { file_id: string; file_size?: number }) => [
  { fileId: file.file_id, size: file.file_size },
];

export function candidatesOf(message: TelegramMessage): Candidate[] {
  const id = message.message_id;
  const out: Candidate[] = [];
  if (message.photo !== undefined && message.photo.length > 0) {
    // The largest size a model takes as an image (5 MB).
    const sizes = [...message.photo].sort((a, b) => area(b) - area(a));
    out.push({
      options: sizes.map((size) => ({ fileId: size.file_id, size: size.file_size })),
      maxBytes: PHOTO_MAX_BYTES,
      name: `photo-${id}.jpg`,
      mimeType: "image/jpeg",
      voice: false,
    });
  }
  const { document, voice, audio, video, video_note: note } = message;
  const file = { maxBytes: FILE_MAX_BYTES, voice: false };
  if (document !== undefined)
    out.push({
      ...file,
      options: one(document),
      name: safeName(document.file_name ?? `file-${id}`),
      mimeType: safeType(document.mime_type, "application/octet-stream"),
    });
  if (voice !== undefined)
    out.push({
      ...file,
      options: one(voice),
      name: `voice-${id}.ogg`,
      mimeType: safeType(voice.mime_type, "audio/ogg"),
      voice: true,
    });
  if (audio !== undefined)
    out.push({
      ...file,
      options: one(audio),
      name: safeName(audio.file_name ?? `audio-${id}.mp3`),
      mimeType: safeType(audio.mime_type, "audio/mpeg"),
    });
  if (video !== undefined) {
    const type = safeType(video.mime_type, "video/mp4");
    out.push({
      ...file,
      options: one(video),
      name: safeName(video.file_name ?? `video-${id}.mp4`),
      // A video never reaches the model as an image because of the type its sender set.
      mimeType: type.startsWith("video/") ? type : "video/mp4",
    });
  }
  if (note !== undefined)
    out.push({
      ...file,
      options: one(note),
      name: `video-note-${id}.mp4`,
      mimeType: "video/mp4",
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

// One file: its first option within the limit, checked by the size the
// message gives, the size getFile gives and the bytes that come.
const fetchOne = async (api: TelegramApi, candidate: Candidate): Promise<FileNote> => {
  const { name, maxBytes } = candidate;
  for (const option of candidate.options) {
    if (option.size !== undefined && option.size > maxBytes) continue;
    try {
      const file = await api.call<TelegramFile>("getFile", { file_id: option.fileId });
      if (file.file_size !== undefined && file.file_size > maxBytes) continue;
      if (file.file_path === undefined) return { kind: "failed", name };
      const bytes = await api.download(file.file_path, maxBytes);
      return {
        kind: "attached",
        file: { name, mimeType: candidate.mimeType, bytes, voice: candidate.voice },
      };
    } catch (error) {
      if (tooLarge(error)) continue;
      if (refused(error)) return { kind: "failed", name };
      throw error;
    }
  }
  // Over Telegram's 20 MB, or a photo with no size a model takes.
  return { kind: maxBytes === FILE_MAX_BYTES ? "too_large" : "failed", name };
};

export async function fetchFiles(
  api: TelegramApi,
  messages: readonly TelegramMessage[],
): Promise<FileNote[]> {
  const notes: FileNote[] = [];
  for (const candidate of messages.flatMap(candidatesOf))
    notes.push(await fetchOne(api, candidate));
  return notes;
}
