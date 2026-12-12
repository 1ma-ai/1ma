import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Webhook } from "standardwebhooks";
import type { BotStore } from "../store.js";
import {
  acceptEvent,
  addSample,
  BODY_HASH_KEPT_MS,
  count,
  DELIVERY_ID_KEPT_MS,
  GITHUB_DELIVERY_KEPT_MS,
  tokenMatches,
} from "./events.js";
import type { RoutineKeys } from "./keys.js";
import { matchesWebhookCall, webhookBodyFits } from "./orca/webhook-matcher.js";
import { pickedData, safeHeaders, scrub, scrubDecoded, viewOf } from "./payload.js";
import type { EventTrigger } from "./schedule.js";
import { getRoutine, type Routine } from "./store.js";

export const HOOKS_PATH = "/hooks";
// The gateway turns /h/<routine>/<token> into these headers.
export const ROUTINE_HEADER = "x-1ma-routine";
export const TOKEN_HEADER = "x-1ma-token";
export const HOOKS_ADDRESS = "https://hooks.1ma.ai/h";
export const BODY_MAX = 64 * 1024;
export const PER_MINUTE = 60;
const MINUTE_MS = 60_000;
const DELIVERY_HEADERS = ["idempotency-key", "x-github-delivery", "x-request-id"] as const;
const SIGNED = ["id", "timestamp", "signature"] as const;
const GITHUB_SIGNATURE = /^sha256=([0-9a-f]{64})$/iu;

export const addressOf = (routineId: string, token: string) =>
  `${HOOKS_ADDRESS}/${routineId}/${token}`;

export interface HookHost {
  store: BotStore;
  now(): number;
  keys: RoutineKeys;
  pausedAll(): Promise<boolean>;
  warn(message: string): void;
  // GitHub's signed test event reached a routine.
  pinged(routineId: string): void;
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const json = (status: number, body: object, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const bare = (status: number) => new Response(null, { status });

async function readCapped(request: Request, max: number): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return bytes;
}

// Standard Webhooks headers, or the same ones Svix names svix-*.
function signedHeaders(headers: Headers): Record<string, string> | null {
  for (const prefix of ["webhook", "svix"]) {
    const values = SIGNED.map((name) => headers.get(`${prefix}-${name}`));
    if (values.every((value) => value !== null))
      return Object.fromEntries(SIGNED.map((name, index) => [`webhook-${name}`, values[index]!]));
  }
  return null;
}

// Requests per routine in the last minute, kept only for known routines.
function limiter() {
  const seen = new Map<string, number[]>();
  return (routineId: string, now: number): number | null => {
    const recent = (seen.get(routineId) ?? []).filter((at) => at > now - MINUTE_MS);
    if (recent.length >= PER_MINUTE) {
      seen.set(routineId, recent);
      return Math.max(1, Math.ceil((recent[0]! + MINUTE_MS - now) / 1000));
    }
    recent.push(now);
    seen.set(routineId, recent);
    return null;
  };
}

type EventRoutine = Routine & { trigger: EventTrigger };

// Receives an event for a routine. An unknown routine, a wrong token or a
// wrong signature get the same bare 404, the first two before the body is read.
export function createHookIntake(host: HookHost) {
  const { store } = host;
  const limited = limiter();

  const routineOf = (headers: Headers): { routine: EventRoutine; token: string } | null => {
    const routineId = headers.get(ROUTINE_HEADER) ?? "";
    const token = headers.get(TOKEN_HEADER) ?? "";
    if (routineId === "" || token === "") return null;
    const routine = getRoutine(store, routineId);
    if (routine === null || routine.trigger.type !== "event") return null;
    if (!tokenMatches(routine.trigger, token)) return null;
    return { routine: routine as EventRoutine, token };
  };

  const verified = (routine: EventRoutine, headers: Headers, bytes: Uint8Array) => {
    const { signature } = routine.trigger;
    if (signature.scheme === "none") return { ok: true, id: null };
    if (signature.scheme === "github") {
      // Not connected yet: no key, nothing is taken.
      const key =
        signature.keyId === undefined ? null : host.keys.read(routine.id, signature.keyId);
      const given = GITHUB_SIGNATURE.exec(headers.get("x-hub-signature-256") ?? "")?.[1];
      if (key === null || given === undefined) return { ok: false, id: null };
      const expected = createHmac("sha256", key).update(bytes).digest();
      return { ok: timingSafeEqual(expected, Buffer.from(given, "hex")), id: null };
    }
    const key = host.keys.read(routine.id, signature.keyId);
    const signed = signedHeaders(headers);
    if (key === null) host.warn(`routine ${routine.id} has no signing key`);
    if (key === null || signed === null) return { ok: false, id: null };
    try {
      new Webhook(key).verify(bytes, signed, { jsonParse: false });
    } catch {
      return { ok: false, id: null };
    }
    return { ok: true, id: signed["webhook-id"]! };
  };

  // Ids are kept hashed: a sender may use its own address as one.
  const deliveryKey = (
    headers: Headers,
    verifiedId: string | null,
    bytes: Uint8Array,
    github: boolean,
  ) => {
    const id =
      verifiedId ??
      DELIVERY_HEADERS.map((name) => headers.get(name)).find(
        (value): value is string => value !== null && value !== "",
      );
    if (id !== undefined)
      return {
        key: `id:${sha256(id)}`,
        keptMs: github ? GITHUB_DELIVERY_KEPT_MS : DELIVERY_ID_KEPT_MS,
      };
    return { key: `body:${sha256(bytes)}`, keptMs: BODY_HASH_KEPT_MS };
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return bare(405);
    const found = routineOf(request.headers);
    if (found === null) return bare(404);
    const { token } = found;
    const wait = limited(found.routine.id, host.now());
    if (wait !== null) {
      count(store, found.routine.id, "limited", host.now());
      return json(429, { status: "limited" }, { "retry-after": String(wait) });
    }
    const length = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > BODY_MAX) return bare(413);
    const bytes = await readCapped(request, BODY_MAX);
    if (bytes === null) return bare(413);
    const signature = verified(found.routine, request.headers, bytes);
    if (!signature.ok) return bare(404);
    const pausedAll = await host.pausedAll();
    // Read again after the waits: a routine deleted, given a new address or a
    // new way to sign meanwhile takes nothing.
    const again = routineOf(request.headers);
    if (
      again === null ||
      again.routine.trigger.signature.scheme !== found.routine.trigger.signature.scheme
    )
      return bare(404);
    const { routine } = again;
    const { trigger } = routine;
    const now = host.now();
    if (pausedAll) {
      count(store, routine.id, "paused", now);
      return json(200, { status: "paused" });
    }
    const text = scrub(new TextDecoder().decode(bytes), token);
    const headers = safeHeaders(request.headers, token);
    const contentType = headers["content-type"] ?? "";
    const parsed = viewOf(headers, text, contentType);
    if (!webhookBodyFits(parsed.body)) return bare(413);
    const call = { headers, body: scrubDecoded(parsed.body, token) };
    const ping = trigger.signature.scheme === "github" && headers["x-github-event"] === "ping";
    if (ping) host.pinged(routine.id);
    if (trigger.filter === null) {
      if (trigger.setupUntil === null || now >= trigger.setupUntil) {
        count(store, routine.id, "paused", now);
        return json(200, { status: "paused" });
      }
      const sample =
        call.body === parsed.body
          ? { contentType, headers, body: text }
          : { contentType: "application/json", headers, body: JSON.stringify(call.body) };
      addSample(store, routine.id, sample, now);
      return json(202, { status: "sample" });
    }
    // GitHub's test event shows a connection works; it never starts a run.
    if (ping) {
      count(store, routine.id, "filtered", now);
      return json(202, { status: "filtered" });
    }
    if (!routine.enabled || routine.pausedReason !== null) {
      count(store, routine.id, "paused", now);
      return json(200, { status: "paused" });
    }
    if (!matchesWebhookCall(trigger.filter, call)) {
      count(store, routine.id, "filtered", now);
      return json(202, { status: "filtered" });
    }
    const outcome = acceptEvent(
      store,
      routine.id,
      {
        ...deliveryKey(request.headers, signature.id, bytes, trigger.signature.scheme === "github"),
        data: pickedData(trigger.filter, call),
      },
      now,
    );
    return json(202, outcome);
  };
}
