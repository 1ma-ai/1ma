import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { tags } from "../contract.js";
import { DAY_MS } from "../limits.js";
import type { BotStore } from "../store.js";
import { keyFileName } from "./keys.js";
import type { EventTrigger } from "./schedule.js";
import { finishRun, insertRun, newId, updateRoutine, type Routine } from "./store.js";

export const EVENTS_PER_RUN = 20;
export const EVENTS_KEPT = 200;
export const EVENTS_KEPT_MS = 30 * DAY_MS;
export const SAMPLES_KEPT = 5;
export const SAMPLES_KEPT_MS = 7 * DAY_MS;
export const SETUP_MS = DAY_MS;
export const DELIVERY_ID_KEPT_MS = DAY_MS;
// Longer than the 3 days GitHub lets a delivery be sent again.
export const GITHUB_DELIVERY_KEPT_MS = 4 * DAY_MS;
export const BODY_HASH_KEPT_MS = 60_000;
export const COUNTS_KEPT_DAYS = 30;

export const COUNTED = ["filtered", "duplicate", "paused", "dropped", "limited"] as const;
export type Counted = (typeof COUNTED)[number];

export type Accepted = { status: "queued" | "folded"; eventId: string };
export type Intake = Accepted | { status: "duplicate" | "dropped" };

export interface Sample {
  id: string;
  receivedAt: number;
  contentType: string;
  headers: Record<string, string>;
  body: string;
}

// The picked fields of one event as `path` and the value's JSON.
export type EventData = Array<[string, string]>;

export interface RoutineEvent {
  id: string;
  runId: string;
  receivedAt: number;
  status: "queued" | "folded";
  data: EventData;
}

const OPEN_RUN = `SELECT 1 FROM routine_runs r
  WHERE r.owner_id = routine_events.owner_id AND r.id = routine_events.run_id
    AND r.status IN ('queued', 'running')`;

const changed = (store: BotStore) => store.changed(tags.routines);

const hashOf = (token: string) => createHash("sha256").update(token, "utf8").digest("hex");

// A new address token, and the hash the routine keeps.
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashOf(token) };
}

export function tokenMatches(trigger: EventTrigger, token: string): boolean {
  if (trigger.tokenHash === null) return false;
  const expected = Buffer.from(trigger.tokenHash, "hex");
  const given = Buffer.from(hashOf(token), "hex");
  return expected.length === given.length && timingSafeEqual(expected, given);
}

// Makes a new address for the routine; the old one stops at once. In setup it
// takes samples for a day from now.
export function issueAddress(
  store: BotStore,
  routine: Routine & { trigger: EventTrigger },
  signature: EventTrigger["signature"],
  now: number,
): string {
  const { token, hash } = newToken();
  updateRoutine(
    store,
    routine.id,
    {
      trigger: {
        ...routine.trigger,
        tokenHash: hash,
        issuedAt: now,
        signature,
        setupUntil: routine.trigger.filter === null ? now + SETUP_MS : null,
      },
    },
    now,
  );
  return token;
}

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);

export function count(store: BotStore, routineId: string, kind: Counted, now: number): void {
  store.database
    .prepare(
      `INSERT INTO routine_event_counts (owner_id, routine_id, day, kind, n, last_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT (owner_id, routine_id, day, kind) DO UPDATE SET n = n + 1, last_at = excluded.last_at`,
    )
    .run(store.owner, routineId, dayOf(now), kind, now);
  changed(store);
}

export function countsOn(store: BotStore, routineId: string, now: number): Record<Counted, number> {
  const counts = Object.fromEntries(COUNTED.map((kind) => [kind, 0])) as Record<Counted, number>;
  for (const { kind, n } of store.database
    .prepare<[string, string, string], { kind: Counted; n: number }>(
      `SELECT kind, n FROM routine_event_counts WHERE owner_id = ? AND routine_id = ? AND day = ?`,
    )
    .all(store.owner, routineId, dayOf(now)))
    if (kind in counts) counts[kind] = n;
  return counts;
}

export function addSample(
  store: BotStore,
  routineId: string,
  sample: Omit<Sample, "id" | "receivedAt">,
  now: number,
): void {
  store.transaction(() => {
    store.database
      .prepare(
        `INSERT INTO routine_event_samples (owner_id, id, routine_id, received_at, content_type,
           headers, body) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        store.owner,
        newId("smp"),
        routineId,
        now,
        sample.contentType,
        JSON.stringify(sample.headers),
        sample.body,
      );
    store.database
      .prepare(
        `DELETE FROM routine_event_samples WHERE owner_id = ? AND id IN (
           SELECT id FROM routine_event_samples WHERE owner_id = ? AND routine_id = ?
           ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ${SAMPLES_KEPT})`,
      )
      .run(store.owner, store.owner, routineId);
    changed(store);
  });
}

export function samplesOf(store: BotStore, routineId: string, now: number): Sample[] {
  return store.database
    .prepare<
      [string, string, number],
      { id: string; receivedAt: number; contentType: string; headers: string; body: string }
    >(
      `SELECT id, received_at AS receivedAt, content_type AS contentType, headers, body
       FROM routine_event_samples WHERE owner_id = ? AND routine_id = ? AND received_at > ?
       ORDER BY received_at DESC, rowid DESC`,
    )
    .all(store.owner, routineId, now - SAMPLES_KEPT_MS)
    .map((row) => ({ ...row, headers: JSON.parse(row.headers) as Record<string, string> }));
}

// Claims the delivery, then folds it into the routine's collecting run or
// opens one, in one transaction: an answer the sender gets is already kept.
export function acceptEvent(
  store: BotStore,
  routineId: string,
  delivery: { key: string; keptMs: number; data: EventData },
  now: number,
): Intake {
  return store.transaction((): Intake => {
    store.database
      .prepare(
        `DELETE FROM routine_event_dedupe WHERE owner_id = ? AND routine_id = ? AND key = ?
           AND expires_at <= ?`,
      )
      .run(store.owner, routineId, delivery.key, now);
    const claimed = store.database
      .prepare(
        `INSERT INTO routine_event_dedupe (owner_id, routine_id, key, expires_at)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(store.owner, routineId, delivery.key, now + delivery.keptMs).changes;
    if (claimed === 0) {
      count(store, routineId, "duplicate", now);
      return { status: "duplicate" };
    }
    const collecting = store.database
      .prepare<[string, string], { id: string; n: number }>(
        `SELECT r.id, (SELECT COUNT(*) FROM routine_events e
            WHERE e.owner_id = r.owner_id AND e.run_id = r.id) AS n
         FROM routine_runs r WHERE r.owner_id = ? AND r.routine_id = ?
           AND r.status = 'queued' AND r.start_attempts = 0`,
      )
      .get(store.owner, routineId);
    if (collecting !== undefined && collecting.n >= EVENTS_PER_RUN) {
      count(store, routineId, "dropped", now);
      return { status: "dropped" };
    }
    const status = collecting === undefined ? "queued" : "folded";
    const runId =
      collecting?.id ??
      insertRun(store, routineId, { status: "queued", scheduledFor: now, trigger: "event" }, now);
    const eventId = newId("evt");
    store.database
      .prepare(
        `INSERT INTO routine_events (owner_id, id, routine_id, run_id, received_at, status, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(store.owner, eventId, routineId, runId, now, status, JSON.stringify(delivery.data));
    // The rows of open runs stay; the oldest of the rest go, EVENTS_KEPT in all.
    const open = store.database
      .prepare<[string, string], { n: number }>(
        `SELECT COUNT(*) AS n FROM routine_events WHERE owner_id = ? AND routine_id = ?
           AND EXISTS (${OPEN_RUN})`,
      )
      .get(store.owner, routineId)!.n;
    store.database
      .prepare(
        `DELETE FROM routine_events WHERE owner_id = ? AND id IN (
           SELECT id FROM routine_events WHERE owner_id = ? AND routine_id = ?
             AND NOT EXISTS (${OPEN_RUN})
           ORDER BY received_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
      )
      .run(store.owner, store.owner, routineId, Math.max(0, EVENTS_KEPT - open));
    changed(store);
    return { status, eventId };
  });
}

interface EventRow {
  id: string;
  runId: string;
  receivedAt: number;
  status: "queued" | "folded";
  data: string;
}

const EVENT_COLUMNS = "id, run_id AS runId, received_at AS receivedAt, status, data";
const toEvent = (row: EventRow): RoutineEvent => ({
  ...row,
  data: JSON.parse(row.data) as EventData,
});

// The batch a run was sealed with, in the order it came.
export function eventsOfRun(store: BotStore, runId: string): RoutineEvent[] {
  return store.database
    .prepare<[string, string], EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM routine_events WHERE owner_id = ? AND run_id = ?
       ORDER BY received_at, rowid`,
    )
    .all(store.owner, runId)
    .map(toEvent);
}

// Only the fields the routine picks now reach its task: the owner may have
// taken some away while the events waited.
export function pickedNow(trigger: EventTrigger, events: RoutineEvent[]): RoutineEvent[] {
  const picked = new Set(trigger.filter?.pick ?? []);
  return events.map((event) => ({
    ...event,
    data: event.data.filter(([path]) => picked.has(path)),
  }));
}

export function recentEvents(store: BotStore, routineId: string, limit: number): RoutineEvent[] {
  return store.database
    .prepare<[string, string, number], EventRow>(
      `SELECT ${EVENT_COLUMNS} FROM routine_events WHERE owner_id = ? AND routine_id = ?
       ORDER BY received_at DESC, rowid DESC LIMIT ?`,
    )
    .all(store.owner, routineId, limit)
    .map(toEvent);
}

// The key files signed routines point to; every other key file goes.
export function signingKeyFiles(store: BotStore): Set<string> {
  return new Set(
    store.database
      .prepare<[string], { id: string; keyId: string | null }>(
        `SELECT id, json_extract("trigger", '$.signature.keyId') AS keyId
           FROM routines WHERE owner_id = ?
           AND json_extract("trigger", '$.type') = 'event'
           AND (json_extract("trigger", '$.signature.scheme') = 'standard-webhooks'
             OR (json_extract("trigger", '$.signature.scheme') = 'github'
               AND json_extract("trigger", '$.signature.keyId') IS NOT NULL))`,
      )
      .all(store.owner)
      .map(({ id, keyId }) => keyFileName(id, keyId ?? undefined)),
  );
}

// Old events, samples, delivery ids and counters go by time, with or without
// traffic.
export function pruneEvents(store: BotStore, now: number): void {
  const { database, owner } = store;
  // Each event goes after 30 days, whatever its run; a run still collecting
  // that is left with none ends. One already attempted ends when it is tried
  // again: its task may exist.
  const expired = database
    .prepare("DELETE FROM routine_events WHERE owner_id = ? AND received_at <= ?")
    .run(owner, now - EVENTS_KEPT_MS).changes;
  if (expired > 0)
    for (const { id } of database
      .prepare<[string], { id: string }>(
        `SELECT r.id FROM routine_runs r WHERE r.owner_id = ? AND r.status = 'queued'
           AND r.start_attempts = 0 AND r.trigger = 'event' AND NOT EXISTS (SELECT 1 FROM routine_events e
             WHERE e.owner_id = r.owner_id AND e.run_id = r.id)`,
      )
      .all(owner))
      finishRun(store, id, "skipped", now, { error: "expired", uncounted: true });
  const removed =
    expired +
    database
      .prepare("DELETE FROM routine_event_samples WHERE owner_id = ? AND received_at <= ?")
      .run(owner, now - SAMPLES_KEPT_MS).changes +
    database
      .prepare("DELETE FROM routine_event_counts WHERE owner_id = ? AND day < ?")
      .run(owner, dayOf(now - COUNTS_KEPT_DAYS * DAY_MS)).changes;
  database
    .prepare("DELETE FROM routine_event_dedupe WHERE owner_id = ? AND expires_at <= ?")
    .run(owner, now);
  if (removed > 0) changed(store);
}
