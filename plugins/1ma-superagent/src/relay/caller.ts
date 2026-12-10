import type Database from "better-sqlite3";
import { readClaims } from "../claims.js";
import type { Executor, QueuedWait } from "../observation.js";
import { missingThread } from "../release/reviews.js";
import {
  type Answer,
  type Exchange,
  MAX_ACKS,
  MAX_METADATA_BYTES,
  MAX_READ,
  MAX_WAITS,
  RELAY_METHOD,
  RELAY_PROTOCOL,
  type RelayItem,
  envelopeSchema,
} from "./contract.js";

const HOUR_MS = 60 * 60_000;
const APPLIED_KEPT_MS = 30 * 24 * HOUR_MS;
export const METADATA_BUDGET_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 200;

// Every write of this server's superagent metadata marks its thread before and after the write, so
// a change during an exchange is never cleared by the answer to the exchange that read it earlier.
export function markDirty(db: Database.Database, threadId: string, now: number): void {
  db.prepare(
    `INSERT INTO relay_dirty (thread_id, changed_at) VALUES (?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET changed_at = MAX(relay_dirty.changed_at + 1, excluded.changed_at)`,
  ).run(threadId, now);
}

export type MarkedWrite = <T>(threadId: string, write: () => Promise<T>) => Promise<T>;
export const unmarked: MarkedWrite = (_threadId, write) => write();

export async function writeMarked<T>(
  db: Database.Database,
  threadId: string,
  now: () => number,
  write: () => Promise<T>,
): Promise<T> {
  markDirty(db, threadId, now());
  try {
    return await write();
  } finally {
    markDirty(db, threadId, now());
  }
}

export interface RelayCallerDeps {
  readonly db: Database.Database;
  readonly local: Executor;
  readonly writeTicket: (
    threadId: string,
    key: string,
    ticket: { head: string; attemptId: string } | null,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly warn: (message: string) => void;
}

export interface RelayTarget {
  readonly server: string;
  readonly url: string;
  readonly token: string;
}

const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

class ExchangeFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExchangeFailed";
  }
}

export class RelayCaller {
  readonly #deps: RelayCallerDeps;
  readonly #warned = new Map<string, number>();

  constructor(deps: RelayCallerDeps) {
    this.#deps = deps;
  }

  async exchange(target: RelayTarget, signal: AbortSignal): Promise<"done" | "failed"> {
    try {
      const sent = await this.#build(target, signal);
      const answer = await this.#post(target, sent.body, signal);
      this.#accept(sent, answer);
      await this.#apply(answer.items, signal);
      return "done";
    } catch (error) {
      if (signal.aborted) throw error;
      this.#warnOnce(
        error instanceof ExchangeFailed
          ? error.message
          : `relay exchange failed: ${describe(error)}`,
      );
      return "failed";
    }
  }

  async #build(target: RelayTarget, signal: AbortSignal) {
    const { db, local } = this.#deps;
    // A failed listing or metadata read is reported, never holding back the acks and the items.
    const snapshot = await local.snapshot(signal).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return {
        observedAt: this.#deps.now(),
        completeness: "failed" as const,
        items: { threads: [], environments: [], projects: [] },
        error: describe(error),
      };
    });
    const dirty = db
      .prepare(
        `SELECT thread_id, changed_at FROM relay_dirty ORDER BY changed_at, thread_id LIMIT ?`,
      )
      .all(MAX_READ) as { thread_id: string; changed_at: number }[];
    const asked = (
      db.prepare(`SELECT thread_id FROM relay_asked ORDER BY thread_id`).all() as {
        thread_id: string;
      }[]
    ).map((row) => row.thread_id);
    const ids = [...new Set([...dirty.map((row) => row.thread_id), ...asked])].slice(0, MAX_READ);
    const found =
      ids.length === 0
        ? { rows: [], unread: [] }
        : await local.readMetadata(ids, signal).catch((error: unknown) => {
            if (signal.aborted) throw error;
            this.#warnOnce(`relay: metadata could not be read: ${describe(error)}`);
            return { rows: [], unread: ids };
          });
    const unread = new Set(found.unread);
    const rowOf = new Map(found.rows.map((row) => [row.threadId, row.metadata]));
    const read: string[] = [];
    const rows: { threadId: string; metadata: unknown }[] = [];
    let budget = METADATA_BUDGET_BYTES;
    for (const id of ids) {
      if (unread.has(id)) continue;
      if (!rowOf.has(id)) {
        read.push(id);
        continue;
      }
      const metadata = rowOf.get(id);
      const size = (JSON.stringify(metadata) ?? "").length;
      if (size > MAX_METADATA_BYTES) {
        this.#warnOnce(`relay: metadata of ${id} is over 64 KiB and is not sent`);
        continue;
      }
      if (size > budget) continue;
      budget -= size;
      read.push(id);
      rows.push({ threadId: id, metadata });
    }
    const included = new Set(read);
    const models: { threadId: string; model: string }[] = [];
    for (const row of rows) {
      if (models.length === MAX_MODELS) break;
      if (readClaims(row.metadata).length === 0) continue;
      const model = await local.threadModel(row.threadId, signal).catch(() => null);
      if (model !== null) models.push({ threadId: row.threadId, model: model.slice(0, 200) });
    }
    const waits: { threadId: string; waits: QueuedWait[] }[] = [];
    for (const thread of snapshot.items.threads) {
      if (waits.length === MAX_WAITS) break;
      if (thread.queuedWork !== "waiting") continue;
      const queued = await local.queuedWaits(thread.threadId, signal).catch(() => null);
      if (queued !== null) waits.push({ threadId: thread.threadId, waits: queued.slice(0, 100) });
    }
    const acks = db
      .prepare(`SELECT seq, result FROM relay_applied WHERE acked_at IS NULL ORDER BY seq LIMIT ?`)
      .all(MAX_ACKS) as { seq: number; result: "done" | "missing" }[];
    const body: Exchange = {
      protocol: RELAY_PROTOCOL,
      server: target.server,
      token: target.token,
      snapshot: {
        observedAt: snapshot.observedAt,
        completeness: snapshot.completeness,
        ...(snapshot.error === undefined ? {} : { error: snapshot.error.slice(0, 2_000) }),
        items: {
          threads: [...snapshot.items.threads],
          environments: [...snapshot.items.environments],
          projects: [...snapshot.items.projects],
        },
      },
      metadata: { read, rows },
      dirty: dirty
        .filter((row) => included.has(row.thread_id))
        .map((row) => ({ threadId: row.thread_id, changedAt: row.changed_at })),
      models,
      waits,
      acks,
    };
    return { body };
  }

  async #post(target: RelayTarget, body: Exchange, signal: AbortSignal) {
    let response: Response;
    try {
      response = await this.#deps.fetch(
        `${target.url}/api/v1/plugins/1ma-superagent/rpc/${RELAY_METHOD}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          redirect: "error",
          signal,
        },
      );
    } catch (error) {
      if (signal.aborted) throw error;
      throw new ExchangeFailed(
        `relay: the control server could not be reached (${describe(error)})`,
      );
    }
    if (response.status !== 200)
      throw new ExchangeFailed(`relay: the control server answered HTTP ${response.status}`);
    const parsed = envelopeSchema.safeParse(await response.json().catch(() => null));
    if (!parsed.success)
      throw new ExchangeFailed("relay: the control server's answer is not valid");
    const answer: Answer = parsed.data.result;
    if (!answer.ok)
      throw new ExchangeFailed(`relay: the control server refused (${answer.refusal})`);
    return answer;
  }

  #accept(sent: { body: Exchange }, answer: Extract<Answer, { ok: true }>) {
    const { db } = this.#deps;
    const now = this.#deps.now();
    db.transaction(() => {
      const acked = db.prepare(`UPDATE relay_applied SET acked_at = ? WHERE seq = ?`);
      for (const ack of sent.body.acks) acked.run(now, ack.seq);
      const clean = db.prepare(`DELETE FROM relay_dirty WHERE thread_id = ? AND changed_at = ?`);
      for (const row of answer.dirtyRead) clean.run(row.threadId, row.changedAt);
      db.prepare(`DELETE FROM relay_asked`).run();
      const ask = db.prepare(`INSERT OR IGNORE INTO relay_asked (thread_id) VALUES (?)`);
      for (const id of answer.want) ask.run(id);
      db.prepare(`DELETE FROM relay_applied WHERE acked_at < ?`).run(now - APPLIED_KEPT_MS);
    })();
  }

  // In order; an item that fails for any reason but a missing task stops the list, so nothing
  // behind it overtakes it. An item handed out again after it was applied is only acked again: the
  // control holds it until an ack arrives.
  async #apply(items: readonly RelayItem[], signal: AbortSignal) {
    const { db, local } = this.#deps;
    const ackAgain = db.prepare(`UPDATE relay_applied SET acked_at = NULL WHERE seq = ?`);
    const record = db.prepare(
      `INSERT OR IGNORE INTO relay_applied (seq, result, at) VALUES (?, ?, ?)`,
    );
    for (const item of items) {
      if (ackAgain.run(item.seq).changes > 0) continue;
      let result: "done" | "missing" = "done";
      try {
        if (item.kind === "ticket") {
          await writeMarked(db, item.threadId, this.#deps.now, () =>
            this.#deps.writeTicket(item.threadId, item.key, item.ticket, signal),
          );
        } else {
          if (local.send === undefined) throw new Error("this server cannot send messages");
          await local.send(item.threadId, item.text, signal);
        }
      } catch (error) {
        if (signal.aborted) throw error;
        if (!missingThread(error)) {
          this.#warnOnce(
            `relay: item ${item.kind} for ${item.threadId} failed: ${describe(error)}`,
          );
          return;
        }
        result = "missing";
      }
      record.run(item.seq, result, this.#deps.now());
    }
  }

  #warnOnce(message: string) {
    const now = this.#deps.now();
    for (const [known, at] of this.#warned) if (at <= now - HOUR_MS) this.#warned.delete(known);
    if (this.#warned.has(message)) return;
    this.#warned.set(message, now);
    this.#deps.warn(message);
  }
}
