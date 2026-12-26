import { fenceQuotedText, inlineUntrusted } from "./orca/quoted-text-fence.js";
import { webhookPicks, type WebhookCallView } from "./orca/webhook-matcher.js";
import type { EventData } from "./events.js";
import type { EventFilter } from "./schedule.js";

export const ADDRESS_MARK = "[address]";
export const EVENT_DATA_MAX = 4_096;
const HEADERS_KEPT_MAX = 40;
const HEADER_VALUE_MAX = 512;
const VALUE_SHOWN_MAX = 200;
const FIELDS_LISTED_MAX = 100;
const FIELD_DEPTH_MAX = 8;

// Header names that carry credentials or say who sent the request (t3 Code's
// list, and forwarding); their values are never kept or shown.
const CREDENTIAL =
  /authorization|cookie|token|secret|signature|key|password|auth|credential|hmac|jwt|session/iu;
const DROPPED = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "via",
]);

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// The address and its token, wherever the sender repeats them (GitHub's ping
// carries the address in hook.config.url).
export function scrub(text: string, token: string): string {
  if (token === "" || !text.includes(token)) return text;
  return text.replace(
    new RegExp(`(?:https?:(?:\\\\?/){2}[^\\s"'<>]*?)?${escaped(token)}`, "gu"),
    ADDRESS_MARK,
  );
}

// Header names in lower case, without credentials or the sender's address.
export function safeHeaders(headers: Headers, token: string): Record<string, string> {
  const kept: Record<string, string> = {};
  let count = 0;
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (count >= HEADERS_KEPT_MAX || DROPPED.has(lower) || lower.startsWith("x-1ma-")) return;
    if (CREDENTIAL.test(lower)) return;
    Object.defineProperty(kept, lower, {
      value: scrub(value, token).slice(0, HEADER_VALUE_MAX),
      enumerable: true,
      writable: true,
      configurable: true,
    });
    count += 1;
  });
  return kept;
}

const isJson = (contentType: string) => /^application\/(?:[\w.+-]+\+)?json\b/iu.test(contentType);
const isForm = (contentType: string) => /^application\/x-www-form-urlencoded\b/iu.test(contentType);

function own(target: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

// The body as the matcher reads it: JSON, a form as an object whose repeated
// keys are arrays, anything else as its text. Live events and the preview on
// samples both read it here.
export function parseBody(text: string, contentType: string): unknown {
  if (isJson(contentType))
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  if (!isForm(contentType)) return text;
  const form: Record<string, unknown> = {};
  for (const [key, value] of new URLSearchParams(text)) {
    const before = Object.getOwnPropertyDescriptor(form, key)?.value as unknown;
    if (Array.isArray(before)) before.push(value);
    else own(form, key, before === undefined ? value : [before, value]);
  }
  return form;
}

// The decoded body with the token replaced in every key and string, the same
// value when nothing held it: JSON escapes and form encoding can spell the
// token anew after the bytes were scrubbed.
export function scrubDecoded(value: unknown, token: string): unknown {
  if (typeof value === "string") return scrub(value, token);
  if (Array.isArray(value)) {
    const items = value.map((item: unknown) => scrubDecoded(item, token));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const kept = entries.map(
    ([key, child]) => [scrub(key, token), scrubDecoded(child, token)] as const,
  );
  if (
    kept.every(([key, child], index) => key === entries[index]![0] && child === entries[index]![1])
  )
    return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of kept) own(result, key, child);
  return result;
}

export function viewOf(
  headers: Record<string, string>,
  text: string,
  contentType: string,
): WebhookCallView {
  return { headers, body: parseBody(text, contentType) };
}

const valueText = (value: unknown) => JSON.stringify(value) ?? String(value);

// The picked fields only, within EVENT_DATA_MAX characters in all.
export function pickedData(filter: EventFilter, call: WebhookCallView): EventData {
  const data: EventData = [];
  let left = EVENT_DATA_MAX;
  for (const { path, value } of webhookPicks(filter, call)) {
    const text = valueText(value);
    const room = left - path.length;
    if (room <= 0) break;
    const kept = text.length <= room ? text : `${text.slice(0, Math.max(0, room - 1))}…`;
    data.push([path, kept]);
    left -= path.length + kept.length;
  }
  return data;
}

// Outside text cannot name a bot, a variable or a command (t3 Code):
// a word joiner after @ and $, and after a / that starts a word.
export function neutralise(text: string): string {
  return text.replace(/[@$]/gu, "$&\u2060").replace(/(^|\s)\//gu, "$1/\u2060");
}

export function fencedLines(data: EventData, max = Number.POSITIVE_INFINITY): string {
  return fenceQuotedText(
    data
      .map(([path, value]) => {
        const shown = value.length <= max ? value : `${value.slice(0, max)}…`;
        return `${inlineUntrusted(path)}: ${neutralise(shown)}`;
      })
      .join("\n"),
  );
}

export type FieldType = "string" | "number" | "boolean" | "null" | "object" | "array";

const typeOf = (value: unknown): FieldType =>
  value === null
    ? "null"
    : Array.isArray(value)
      ? "array"
      : (typeof value as "string" | "number" | "boolean" | "object");

// The paths a condition or pick can name, with their types: what an agent
// sees of a sample without its values.
export function fieldsOf(call: WebhookCallView): Array<{ path: string; type: FieldType }> {
  const fields: Array<{ path: string; type: FieldType }> = [];
  const walk = (value: unknown, path: string, depth: number) => {
    if (fields.length >= FIELDS_LISTED_MAX) return;
    const type = typeOf(value);
    if (type === "array" && depth < FIELD_DEPTH_MAX && (value as unknown[]).length > 0) {
      walk((value as unknown[])[0], `${path}[0]`, depth + 1);
      return;
    }
    if (type === "object" && depth < FIELD_DEPTH_MAX) {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 0) {
        for (const [key, child] of entries)
          if (/^[^.[\]\s]+$/u.test(key)) walk(child, `${path}.${key}`, depth + 1);
        return;
      }
    }
    fields.push({ path, type });
  };
  for (const name of Object.keys(call.headers)) walk(call.headers[name], `headers.${name}`, 1);
  walk(call.body, "body", 0);
  return fields;
}

// A sample's fields with their values, cut and fenced, for the owner's turn.
export function shownValues(call: WebhookCallView): string {
  const data: EventData = [];
  for (const { path } of fieldsOf(call)) {
    const [value] = webhookPicks({ pick: [path] }, call);
    data.push([path, valueText(value?.value)]);
  }
  return fencedLines(data, VALUE_SHOWN_MAX);
}

// A run's first message: the routine's own, then each event's picked fields
// fenced as data.
export function eventMessage(
  message: string,
  events: ReadonlyArray<{ receivedAt: number; data: EventData }>,
  text: {
    event(index: number, total: number, at: string): string;
    noFields: string;
  },
): string {
  const blocks = events.map(({ receivedAt, data }, index) => {
    const head = text.event(index + 1, events.length, new Date(receivedAt).toISOString());
    return data.length === 0 ? `${head} ${text.noFields}` : `${head}\n${fencedLines(data)}`;
  });
  return [message, ...blocks].join("\n\n");
}
