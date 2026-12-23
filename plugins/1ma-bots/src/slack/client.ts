import { SocketModeClient } from "@slack/socket-mode";
import {
  LogLevel,
  WebAPIHTTPError,
  WebAPIPlatformError,
  WebAPIRateLimitedError,
  WebClient,
  type FetchFunction,
  type Logger,
} from "@slack/web-api";
import { sanitizeSlackRefusalDetail } from "./orca/shared/connector-bot-slack-contract.js";

export const SLACK_API_BASE = "https://slack.com/api/";
const TEST_API_BASE = /^http:\/\/127\.0\.0\.1:\d{2,5}\/api\/$/u;
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const REDIRECTS_MAX = 5;

// Slack's own hosts (t3code's Slack adapter, MIT): the bot token goes to no
// other, and on the end-to-end tests' loopback only to their fake Slack. A
// file's own address is on files.slack.com; its redirects may go to any of them.
const isSlackHost = (host: string) =>
  host === "slack.com" ||
  host.endsWith(".slack.com") ||
  host === "slack-gov.com" ||
  host.endsWith(".slack-gov.com");
const onFileHost = (apiBase: string) => {
  const test = TEST_API_BASE.test(apiBase) ? new URL(apiBase).origin : null;
  return (address: string, first: boolean) => {
    const url = URL.canParse(address) ? new URL(address) : null;
    if (url === null || url.username !== "" || url.password !== "") return false;
    if (test !== null && url.origin === test) return true;
    if (url.protocol !== "https:" || url.port !== "") return false;
    return first ? url.hostname === "files.slack.com" : isSlackHost(url.hostname);
  };
};

// Slack itself, unless the end-to-end tests point the server at their fake
// Slack on loopback; any other value is refused, so no token leaves for
// another host.
export function slackApiBase(testBase: string | undefined, warn: (message: string) => void) {
  if (testBase === undefined || testBase === "") return SLACK_API_BASE;
  if (TEST_API_BASE.test(testBase)) return testBase;
  warn("E2E_SLACK_API_BASE is not a loopback address and is ignored.");
  return SLACK_API_BASE;
}

// What Slack answered that retrying cannot change.
const PASSING = new Set([
  "ratelimited",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);
// The token stopped working: the app was removed or its token revoked.
export const REVOKED = new Set(["invalid_auth", "token_revoked", "account_inactive", "not_authed"]);

// What Slack or the network said, through Orca's sanitiser: Slack may quote
// a token in its reason, and none ever reaches a log, an agent or a page.
export class SlackApiError extends Error {
  readonly reason: string;
  constructor(
    readonly method: string,
    // Slack's own error code, or null when Slack was not reached.
    readonly code: string | null,
    detail: string,
  ) {
    const reason = sanitizeSlackRefusalDetail(detail) ?? code ?? "no answer";
    super(`Slack ${method}: ${reason}`);
    this.name = "SlackApiError";
    this.reason = reason;
  }

  get passing() {
    return this.code === null || PASSING.has(this.code) || this.code.startsWith("http_5");
  }
}

// Slack's error codes are short snake_case words. Anything else where the
// code goes is an answer nobody can read, not a refusal, and may hold the
// app's secrets.
const CODE = /^[a-z][a-z0-9_]{0,63}$/u;

const errorOf = (method: string, error: unknown): SlackApiError => {
  if (error instanceof SlackApiError) return error;
  if (error instanceof WebAPIPlatformError) {
    const code = error.data.error;
    if (typeof code !== "string" || !CODE.test(code))
      return new SlackApiError(method, null, "an answer that could not be read");
    const notes = error.data.response_metadata?.messages ?? [];
    return new SlackApiError(method, code, [code, ...notes].join(" "));
  }
  if (error instanceof WebAPIRateLimitedError)
    return new SlackApiError(method, "ratelimited", "ratelimited");
  if (error instanceof WebAPIHTTPError)
    return new SlackApiError(method, `http_${error.statusCode}`, `HTTP ${error.statusCode}`);
  // The library names the address it called (a file's one-time upload URL)
  // in its own errors: kept out like the tokens.
  const detail = error instanceof Error ? error.message : String(error);
  return new SlackApiError(
    method,
    null,
    detail.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s,)]+/giu, "<address>"),
  );
};

// The libraries log through this: nothing below a warning, and every line
// through the sanitiser (their debug lines carry request bodies).
const loggerOf = (warn: (message: string) => void): Logger => {
  const line = (parts: unknown[]) =>
    warn(`Slack: ${sanitizeSlackRefusalDetail(parts.map(String).join(" ")) ?? ""}`);
  return {
    debug: () => {},
    info: () => {},
    warn: (...parts: unknown[]) => line(parts),
    error: (...parts: unknown[]) => line(parts),
    setLevel: () => {},
    getLevel: () => LogLevel.WARN,
    setName: () => {},
  };
};

export type Fetch = FetchFunction;

const isObject = (body: string) => {
  try {
    const value: unknown = JSON.parse(body);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
};

// The WebClient takes a body that is not JSON for a refusal whose code is
// the whole body. An answer of Slack's API that is not a JSON object is
// handed on as a bad gateway instead: nothing is concluded from it, and its
// text goes nowhere. Answers from elsewhere (file uploads) are left as they are.
const readable =
  (fetch: Fetch, apiBase: string): Fetch =>
  async (url, init) => {
    const response = await fetch(url, init);
    if (
      !String(url).startsWith(apiBase) ||
      response.status !== 200 ||
      response.headers.get("content-type") === "application/gzip"
    )
      return response;
    const body = await response.text();
    const ok = isObject(body);
    return {
      ok,
      status: ok ? 200 : 502,
      statusText: ok ? response.statusText : "Bad Gateway",
      url: response.url,
      headers: response.headers,
      text: async () => (ok ? body : ""),
      json: async () => (ok ? JSON.parse(body) : null),
      arrayBuffer: async () => new TextEncoder().encode(ok ? body : "").buffer,
    };
  };

export interface SlackApi {
  call<T = Record<string, unknown>>(method: string, args?: Record<string, unknown>): Promise<T>;
  // A file's bytes from Slack's file host with the bot token, or "too_large"
  // past maxBytes. Each redirect is followed by hand and must stay on Slack.
  download(url: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer> | "too_large">;
  // A file in a conversation, with a comment above it when there is one.
  // `before` runs ahead of each request it takes; what it throws ends the upload.
  upload(
    file: {
      channel: string;
      threadTs?: string | null;
      name: string;
      content: string | Uint8Array<ArrayBuffer>;
      comment: string | null;
    },
    before?: () => void,
  ): Promise<void>;
}

// One delivery from Slack over Socket Mode. It is acknowledged once kept:
// Slack sends an unacknowledged one again.
export interface SlackEnvelope {
  id: string;
  type: string;
  body: unknown;
  ack(): Promise<void>;
}

export interface SlackSocket {
  // Settles when the connection ended, for any reason.
  closed: Promise<void>;
  close(): Promise<void>;
}

export interface SlackClient {
  // Bearer tokens go in the Authorization header; null for methods that take
  // none (tooling.tokens.rotate, oauth.v2.access).
  api(token: string | null): SlackApi;
  // Resolves once Slack said hello on the new connection; the signal ends a
  // connection still opening.
  socket(
    appToken: string,
    onEnvelope: (envelope: SlackEnvelope) => Promise<void>,
    signal: AbortSignal,
  ): Promise<SlackSocket>;
}

// One file from Slack's file host. Errors name only the status: the address
// is Slack's, the token never part of it.
const downloadWith = async (
  fetchFile: typeof globalThis.fetch,
  allowed: (address: string, first: boolean) => boolean,
  token: string | null,
  url: string,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | "too_large"> => {
  const fail = (code: string | null, detail: string) =>
    new SlackApiError("files.download", code, detail);
  if (token === null) throw fail("not_authed", "not_authed");
  let address = url;
  for (let hop = 0; hop <= REDIRECTS_MAX; hop += 1) {
    if (!allowed(address, hop === 0)) throw fail("file_host", "a file address off Slack");
    let response: Response;
    try {
      response = await fetchFile(address, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "manual",
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
    } catch {
      throw fail(null, "no answer");
    }
    const { status } = response;
    if (status >= 300 && status < 400) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (location === null || !URL.canParse(location, address))
        throw fail(`http_${status}`, `HTTP ${status}`);
      address = new URL(location, address).href;
      continue;
    }
    if (status === 429) {
      await response.body?.cancel().catch(() => undefined);
      throw fail("ratelimited", "ratelimited");
    }
    if (status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      throw fail(`http_${status}`, `HTTP ${status}`);
    }
    // Slack answers a token it does not take with its sign-in page.
    if ((response.headers.get("content-type") ?? "").toLowerCase().includes("text/html")) {
      await response.body?.cancel().catch(() => undefined);
      throw fail("html_answer", "a page instead of the file");
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      if (Number(response.headers.get("content-length") ?? 0) > maxBytes) {
        await response.body?.cancel().catch(() => undefined);
        return "too_large";
      }
      const reader = response.body?.getReader();
      for (;;) {
        const read = await reader?.read();
        if (read === undefined || read.done) break;
        size += read.value.byteLength;
        if (size > maxBytes) {
          await reader?.cancel().catch(() => undefined);
          return "too_large";
        }
        parts.push(read.value);
      }
    } catch {
      throw fail(null, "no answer");
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.byteLength;
    }
    return bytes;
  }
  throw fail("redirects", "too many redirects");
};

export function slackClient(options: {
  apiBase: string;
  warn: (message: string) => void;
  fetch?: Fetch;
  // Files come from Slack's file host, outside the Web API.
  fetchFile?: typeof globalThis.fetch;
}): SlackClient {
  const logger = loggerOf(options.warn);
  const fetchFile = options.fetchFile ?? ((url, init) => globalThis.fetch(url, init));
  const allowed = onFileHost(options.apiBase);
  const fetch = readable(
    options.fetch ?? ((url, init) => globalThis.fetch(url, init)),
    options.apiBase,
  );
  // Retrying is the caller's: an event is tried again from the database, a
  // tool's call by the owner.
  const webOptions = {
    slackApiUrl: options.apiBase,
    logger,
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: REQUEST_TIMEOUT_MS,
    allowAbsoluteUrls: false,
    fetch,
  };
  return {
    api: (token) => {
      const web = new WebClient(token ?? undefined, webOptions);
      return {
        call: async <T>(method: string, args: Record<string, unknown> = {}) => {
          try {
            return (await web.apiCall(method, args)) as T;
          } catch (error) {
            throw errorOf(method, error);
          }
        },
        download: (url, maxBytes) => downloadWith(fetchFile, allowed, token, url, maxBytes),
        upload: async (file, before = () => {}) => {
          // The library makes several requests of it, the last one shows the file.
          const held: { error?: unknown } = {};
          const uploads = new WebClient(token ?? undefined, {
            ...webOptions,
            fetch: async (url, init) => {
              try {
                before();
              } catch (error) {
                held.error = error;
                throw error;
              }
              return fetch(url, init);
            },
          });
          try {
            const content = {
              filename: file.name,
              file:
                typeof file.content === "string"
                  ? Buffer.from(file.content, "utf8")
                  : Buffer.from(file.content),
              ...(file.comment !== null && { initial_comment: file.comment }),
            };
            await uploads.filesUploadV2(
              file.threadTs == null
                ? { channel_id: file.channel, ...content }
                : { channel_id: file.channel, thread_ts: file.threadTs, ...content },
            );
          } catch (error) {
            throw "error" in held ? held.error : errorOf("files.uploadV2", error);
          }
        },
      };
    },
    socket: async (appToken, onEnvelope, signal) => {
      // The connection is opened again by the caller, so Slack's routine
      // refreshes and a revoked token end here instead of in the library;
      // the library would otherwise retry apps.connections.open 100 times.
      const socket = new SocketModeClient({
        appToken,
        logger,
        autoReconnectEnabled: false,
        clientOptions: {
          slackApiUrl: options.apiBase,
          timeout: REQUEST_TIMEOUT_MS,
          retryConfig: { retries: 0 },
          fetch,
        },
      });
      const closed = new Promise<void>((resolve) => socket.once("disconnected", () => resolve()));
      socket.on(
        "slack_event",
        (envelope: {
          envelope_id?: unknown;
          type?: unknown;
          body?: unknown;
          ack(): Promise<void>;
        }) => {
          if (typeof envelope.envelope_id !== "string" || typeof envelope.type !== "string") return;
          onEnvelope({
            id: envelope.envelope_id,
            type: envelope.type,
            body: envelope.body,
            ack: () => envelope.ack(),
          }).catch((error: unknown) =>
            options.warn(
              `A Slack delivery was not kept and Slack sends it again: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
        },
      );
      const stop = () => void socket.disconnect().catch(() => {});
      signal.addEventListener("abort", stop, { once: true });
      try {
        signal.throwIfAborted();
        await socket.start();
        signal.throwIfAborted();
      } catch (error) {
        await socket.disconnect().catch(() => {});
        throw errorOf("apps.connections.open", error);
      } finally {
        signal.removeEventListener("abort", stop);
      }
      return { closed, close: () => socket.disconnect() };
    },
  };
}
