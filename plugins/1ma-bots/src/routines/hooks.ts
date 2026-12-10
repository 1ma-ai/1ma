import { createHash } from "node:crypto";
import { Webhook } from "standardwebhooks";
import type { BotStore } from "../store.js";
import {
  acceptEvent,
  addSample,
  BODY_HASH_KEPT_MS,
  count,
  DELIVERY_ID_KEPT_MS,
  tokenMatches,
} from "./events.js";
import type { RoutineKeys } from "./keys.js";
import { matchesWebhookCall, webhookBodyFits } from "./orca/webhook-matcher.js";
import { pickedData, safeHeaders, scrub, viewOf } from "./payload.js";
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
const DELIVERY_ID_MAX = 200;
const DELIVERY_HEADERS = ["idempotency-key", "x-github-delivery", "x-request-id"] as const;
const SIGNED = ["id", "timestamp", "signature"] as const;

export const addressOf = (routineId: string, token: string) =>
  `${HOOKS_ADDRESS}/${routineId}/${token}`;

export interface HookHost {
  store: BotStore;
  now(): number;
  keys: RoutineKeys;
  pausedAll(): Promise<boolean>;
  warn(message: string): void;
}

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
    if (routine.trigger.signature.scheme === "none") return { ok: true, id: null };
    const key = host.keys.read(routine.id);
    const signed = signedHeaders(headers);
    if (key === null) host.warn(`routine ${routine.id} has no signing key`);
    if (key === null || signed === null) return { ok: false, id: null };
    try {
      new Webhook(key).verify(bytes, signed);
    } catch {
      return { ok: false, id: null };
    }
    return { ok: true, id: signed["webhook-id"]! };
  };

  const deliveryKey = (headers: Headers, verifiedId: string | null, bytes: Uint8Array) => {
    const id =
      verifiedId ??
      DELIVERY_HEADERS.map((name) => headers.get(name)).find(
        (value): value is string => value !== null && value !== "",
      );
    if (id !== undefined && id.length <= DELIVERY_ID_MAX)
      return { key: `id:${id}`, keptMs: DELIVERY_ID_KEPT_MS };
    return {
      key: `body:${createHash("sha256").update(bytes).digest("hex")}`,
      keptMs: BODY_HASH_KEPT_MS,
    };
  };

  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") return bare(405);
    const found = routineOf(request.headers);
    if (found === null) return bare(404);
    const { routine, token } = found;
    const { trigger } = routine;
    const wait = limited(routine.id, host.now());
    if (wait !== null) {
      count(store, routine.id, "limited", host.now());
      return json(429, { status: "limited" }, { "retry-after": String(wait) });
    }
    const length = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(length) && length > BODY_MAX) return bare(413);
    const bytes = await readCapped(request, BODY_MAX);
    if (bytes === null) return bare(413);
    const signature = verified(routine, request.headers, bytes);
    if (!signature.ok) return bare(404);
    const text = scrub(new TextDecoder().decode(bytes), token);
    const headers = safeHeaders(request.headers, token);
    const contentType = headers["content-type"] ?? "";
    const now = host.now();
    if (await host.pausedAll()) {
      count(store, routine.id, "paused", now);
      return json(200, { status: "paused" });
    }
    if (trigger.filter === null) {
      if (trigger.setupUntil === null || now >= trigger.setupUntil) {
        count(store, routine.id, "paused", now);
        return json(200, { status: "paused" });
      }
      addSample(store, routine.id, { contentType, headers, body: text }, now);
      return json(202, { status: "sample" });
    }
    if (!routine.enabled || routine.pausedReason !== null) {
      count(store, routine.id, "paused", now);
      return json(200, { status: "paused" });
    }
    const call = viewOf(headers, text, contentType);
    if (!webhookBodyFits(call.body)) return bare(413);
    if (!matchesWebhookCall(trigger.filter, call)) {
      count(store, routine.id, "filtered", now);
      return json(202, { status: "filtered" });
    }
    const outcome = acceptEvent(
      store,
      routine.id,
      {
        ...deliveryKey(request.headers, signature.id, bytes),
        data: pickedData(trigger.filter, call),
      },
      now,
    );
    return json(202, outcome);
  };
}
