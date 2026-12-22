export const TELEGRAM_API_BASE = "https://api.telegram.org";
const TEST_API_BASE = /^http:\/\/127\.0\.0\.1:\d{2,5}$/u;

// Telegram itself, unless the end-to-end tests point the server at their fake
// Bot API on loopback; any other value is refused, so the token never leaves
// for another host.
export function telegramApiBase(testBase: string | undefined, warn: (message: string) => void) {
  if (testBase === undefined || testBase === "") return TELEGRAM_API_BASE;
  if (TEST_API_BASE.test(testBase)) return testBase;
  warn("E2E_TELEGRAM_API_BASE is not a loopback address and is ignored.");
  return TELEGRAM_API_BASE;
}
// getUpdates waits this long for news; the request itself may take a little longer.
export const LONG_POLL_SECONDS = 50;
const REQUEST_TIMEOUT_MS = 20_000;
// Up to 25 MiB over a slow line.
const UPLOAD_TIMEOUT_MS = 120_000;
const LONG_POLL_TIMEOUT_MS = (LONG_POLL_SECONDS + 15) * 1000;
// 20 MB at a slow link still fits.
const DOWNLOAD_TIMEOUT_MS = 120_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

// What Telegram or the network said, never the token: it is part of the
// request's address, so nothing from the request is quoted.
export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    // Telegram's error_code, or the HTTP status; null when not reached.
    readonly status: number | null,
    readonly description: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Telegram ${method}: ${description}`);
    this.name = "TelegramApiError";
  }
}

export interface TelegramApi {
  call<T>(method: string, params?: Record<string, unknown>, signal?: AbortSignal): Promise<T>;
  // A file as multipart form data (sendDocument).
  upload<T>(
    method: string,
    params: Record<string, string>,
    file: {
      field: string;
      name: string;
      content: string | Uint8Array<ArrayBuffer>;
      mimeType?: string;
    },
  ): Promise<T>;
  // A file a message carries, by the path getFile gave; at most `maxBytes`.
  download(path: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer>>;
}

interface Envelope {
  ok?: unknown;
  result?: unknown;
  description?: unknown;
  error_code?: unknown;
  parameters?: { retry_after?: unknown };
}

export function telegramApi(token: string, fetch: Fetch, base = TELEGRAM_API_BASE): TelegramApi {
  const redact = (text: string) => (token === "" ? text : text.replaceAll(token, "[token]"));
  const send = async <T>(method: string, init: RequestInit, timeoutMs: number) => {
    let response: Response;
    try {
      response = await fetch(`${base}/bot${token}/${method}`, {
        ...init,
        signal: AbortSignal.any([
          AbortSignal.timeout(timeoutMs),
          ...(init.signal ? [init.signal] : []),
        ]),
      });
    } catch (error) {
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new TelegramApiError(method, null, aborted ? "aborted" : "network error");
    }
    let body: Envelope;
    try {
      body = (await response.json()) as Envelope;
    } catch {
      throw new TelegramApiError(method, response.status, `HTTP ${response.status}`);
    }
    if (body.ok === true) return body.result as T;
    const description =
      typeof body.description === "string" ? redact(body.description).slice(0, 300) : "failed";
    const retryAfter = body.parameters?.retry_after;
    throw new TelegramApiError(
      method,
      typeof body.error_code === "number" ? body.error_code : response.status,
      description,
      typeof retryAfter === "number" ? retryAfter : null,
    );
  };
  return {
    call: (method, params = {}, signal) =>
      send(
        method,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(params),
          ...(signal && { signal }),
        },
        method === "getUpdates" ? LONG_POLL_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
      ),
    upload: (method, params, file) => {
      const form = new FormData();
      for (const [name, value] of Object.entries(params)) form.append(name, value);
      const type = file.mimeType ?? "text/markdown";
      form.append(file.field, new Blob([file.content], { type }), file.name);
      return send(method, { method: "POST", body: form }, UPLOAD_TIMEOUT_MS);
    },
    // The address holds the token too, so errors name only the status.
    download: async (path, maxBytes) => {
      let response: Response;
      try {
        response = await fetch(`${base}/file/bot${token}/${path}`, {
          method: "GET",
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
      } catch (error) {
        const aborted = error instanceof Error && error.name === "AbortError";
        throw new TelegramApiError("download", null, aborted ? "aborted" : "network error");
      }
      if (!response.ok)
        throw new TelegramApiError("download", response.status, `HTTP ${response.status}`);
      // Stopping a body that is too big must not decide the error either.
      const tooBig = async (stop: Promise<void> | undefined) => {
        await stop?.catch(() => undefined);
        return new TelegramApiError("download", 400, "file is too big");
      };
      const parts: Uint8Array[] = [];
      let size = 0;
      try {
        if (Number(response.headers.get("content-length") ?? 0) > maxBytes)
          throw await tooBig(response.body?.cancel());
        const reader = response.body?.getReader();
        for (;;) {
          const read = await reader?.read();
          if (read === undefined || read.done) break;
          size += read.value.byteLength;
          if (size > maxBytes) throw await tooBig(reader?.cancel());
          parts.push(read.value);
        }
      } catch (error) {
        if (error instanceof TelegramApiError) throw error;
        throw new TelegramApiError("download", null, "network error");
      }
      const bytes = new Uint8Array(size);
      let at = 0;
      for (const part of parts) {
        bytes.set(part, at);
        at += part.byteLength;
      }
      return bytes;
    },
  };
}

export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  is_forum?: boolean;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  entities?: TelegramEntity[];
  caption_entities?: TelegramEntity[];
  // The owner picked people in Telegram's contact picker (KeyboardButtonRequestUsers).
  contact?: { user_id?: number; phone_number: string };
  users_shared?: { request_id: number; users: TelegramSharedUser[] };
  // Someone else wrote it: the sender only passed it on.
  forward_origin?: { type: string };
  // In groups (step 4).
  reply_to_message?: TelegramMessage;
  message_thread_id?: number;
  is_topic_message?: boolean;
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  // Files (step 5). An album comes as one message per file with the same
  // media_group_id.
  media_group_id?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramFileRef & { file_name?: string; mime_type?: string };
  voice?: TelegramFileRef & { mime_type?: string };
  audio?: TelegramFileRef & { file_name?: string; mime_type?: string };
  video?: TelegramFileRef & { file_name?: string; mime_type?: string };
  video_note?: TelegramFileRef;
}

export interface TelegramFileRef {
  file_id: string;
  file_size?: number;
}

export interface TelegramPhotoSize extends TelegramFileRef {
  width: number;
  height: number;
}

// What getFile returns; `file_path` is missing when Telegram cannot give the file.
export interface TelegramFile extends TelegramFileRef {
  file_path?: string;
}

export interface TelegramSharedUser {
  user_id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  my_chat_member?: {
    chat: TelegramChat;
    from: TelegramUser;
    new_chat_member: TelegramChatMember;
    old_chat_member: TelegramChatMember;
  };
  callback_query?: TelegramCallbackQuery;
}

// Offsets and lengths count UTF-16 code units, as JavaScript strings do.
export interface TelegramEntity {
  type: string;
  offset: number;
  length: number;
  // For "text_mention": the account the text links to.
  user?: { id: number };
}

// A restricted member may also have left: then `is_member` is false.
export interface TelegramChatMember {
  status: string;
  is_member?: boolean;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: { message_id: number; chat: TelegramChat };
  data?: string;
}

export const displayName = (user: TelegramUser) =>
  [user.first_name, user.last_name].filter(Boolean).join(" ").slice(0, 64);
