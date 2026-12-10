import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type Database from "better-sqlite3";
import {
  type Answer,
  type Exchange,
  MAX_ITEMS,
  MAX_READ,
  RELAY_PROTOCOL,
  type RelayItem,
} from "./contract.js";

const DAY_MS = 24 * 60 * 60_000;
export const SETTLED_KEPT_MS = 30 * DAY_MS;
const SCAN_LIMIT = 500;

// What becomes of a relayed message when its item is about to be handed out: still `send`, or
// dropped because its review moved on or its address changed (the review path then decides).
export type RelayedFate = (
  messageId: string,
  serverId: string,
  threadId: string,
) => "send" | "dropped";

const digest = (value: string) => createHash("sha256").update(value).digest();

export function tokenMatches(expected: string | undefined, given: string): boolean {
  const wanted = digest(expected ?? "");
  const equal = timingSafeEqual(wanted, digest(given));
  return expected !== undefined && equal;
}

interface ItemRow {
  seq: number;
  thread_id: string;
  kind: "ticket" | "message";
  item_key: string;
  payload: string;
}

// This control's identity, created once: a caller's receipts and acks belong to one control.
export function relayIdentity(db: Database.Database): string {
  db.prepare(`INSERT OR IGNORE INTO relay_state (name, value) VALUES ('identity', ?)`).run(
    randomUUID(),
  );
  return (
    db.prepare(`SELECT value FROM relay_state WHERE name = 'identity'`).get() as { value: string }
  ).value;
}

// The peers read by relay now. A peer that starts being read by relay starts from nothing stored,
// so nothing read before (by relay before a pull period) passes for a current read. A peer that
// stops loses its stored state and outbox; its relayed messages return to delivery.
export function enrollRelayPeers(
  db: Database.Database,
  peers: readonly string[],
  now: number,
): void {
  db.transaction(() => {
    const enrolled = (
      db.prepare(`SELECT server FROM relay_enrolled`).all() as { server: string }[]
    ).map((row) => row.server);
    // What it sent stays known, as not read since: a claim of a task that is no longer listed has
    // no other way back.
    const forget = (server: string) => {
      for (const table of ["relay_peers", "relay_want"])
        db.prepare(`DELETE FROM ${table} WHERE server = ?`).run(server);
      db.prepare(`UPDATE relay_metadata SET fresh = 0, model = NULL WHERE server = ?`).run(server);
    };
    for (const server of peers)
      if (!enrolled.includes(server)) {
        db.prepare(`INSERT INTO relay_enrolled (server) VALUES (?)`).run(server);
      }
    for (const server of enrolled)
      if (!peers.includes(server)) {
        forget(server);
        db.prepare(`DELETE FROM relay_enrolled WHERE server = ?`).run(server);
        db.prepare(
          `UPDATE relay_items SET state = 'superseded', settled_at = ? WHERE server = ? AND state = 'pending'`,
        ).run(now, server);
        db.prepare(
          `UPDATE release_messages SET state = 'pending', attempts = 0, next_at = ?, updated_at = ?
           WHERE server_id = ? AND state = 'relayed'`,
        ).run(now, now, server);
      }
  })();
}

export class RelayControl {
  readonly #db: Database.Database;
  readonly #now: () => number;
  readonly #warn: (message: string) => void;
  readonly #warned = new Map<string, number>();

  constructor(
    db: Database.Database,
    now: () => number = Date.now,
    warn: (message: string) => void = () => {},
  ) {
    this.#db = db;
    this.#now = now;
    this.#warn = warn;
  }

  exchange(input: Exchange, peers: ReadonlyMap<string, string>, fate: RelayedFate): Answer {
    if (!tokenMatches(peers.get(input.server), input.token))
      return { ok: false, refusal: "unauthorized" };
    const server = input.server;
    const now = this.#now();
    if (input.protocol !== RELAY_PROTOCOL) {
      this.#warnOnce(
        `relay: ${server} speaks protocol ${input.protocol}, this server ${RELAY_PROTOCOL}`,
        now,
      );
      return { ok: false, refusal: "protocol", supported: RELAY_PROTOCOL };
    }
    const control = relayIdentity(this.#db);
    return this.#db.transaction((): Answer => {
      this.#store(server, input, now);
      if (input.control === control) this.#settle(server, input.acks, now);
      this.#cleanup(server, now);
      return {
        ok: true,
        protocol: RELAY_PROTOCOL,
        control,
        want: this.#want(server),
        dirtyRead: input.dirty,
        items: this.#items(server, fate, now),
      };
    })();
  }

  #store(server: string, input: Exchange, now: number) {
    const waits = Object.fromEntries(input.waits.map((entry) => [entry.threadId, entry.waits]));
    this.#db
      .prepare(
        `INSERT INTO relay_peers (server, snapshot, waits, received_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (server) DO UPDATE SET snapshot = excluded.snapshot, waits = excluded.waits,
           received_at = excluded.received_at`,
      )
      .run(server, JSON.stringify(input.snapshot), JSON.stringify(waits), now);
    const rows = new Map(input.metadata.rows.map((row) => [row.threadId, row]));
    const models = new Map(input.models.map((entry) => [entry.threadId, entry.model]));
    // A read replaces the model too: a model the caller could not read is unknown, not the old one.
    const write = this.#db.prepare(
      `INSERT INTO relay_metadata (server, thread_id, metadata, project_id, provider_id, model, read_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (server, thread_id) DO UPDATE SET metadata = excluded.metadata,
         project_id = COALESCE(excluded.project_id, relay_metadata.project_id),
         provider_id = COALESCE(excluded.provider_id, relay_metadata.provider_id),
         model = excluded.model, read_at = excluded.read_at, fresh = 1`,
    );
    for (const id of input.metadata.read) {
      const row = rows.get(id);
      write.run(
        server,
        id,
        row === undefined ? null : JSON.stringify(row.metadata),
        row?.projectId ?? null,
        row?.providerId ?? null,
        models.get(id) ?? null,
        now,
      );
    }
  }

  // Only the authenticated peer's own outstanding items settle.
  #settle(server: string, acks: Exchange["acks"], now: number) {
    const settle = this.#db.prepare(
      `UPDATE relay_items SET state = ?, settled_at = ? WHERE seq = ? AND server = ? AND state = 'pending'
       RETURNING kind, item_key`,
    );
    for (const ack of acks) {
      const settled = settle.get(ack.result, now, ack.seq, server) as
        | { kind: string; item_key: string }
        | undefined;
      if (settled?.kind !== "message") continue;
      if (ack.result === "done") {
        this.#db
          .prepare(
            `UPDATE release_messages SET state = 'sent', updated_at = ?, last_error = NULL
             WHERE message_id = ? AND state = 'relayed'`,
          )
          .run(now, settled.item_key);
        continue;
      }
      const message = this.#db
        .prepare(
          `UPDATE release_messages SET state = 'undeliverable', updated_at = ?, last_error = 'thread_not_found'
           WHERE message_id = ? AND state = 'relayed' RETURNING attempt_id`,
        )
        .get(now, settled.item_key) as { attempt_id: string } | undefined;
      if (message !== undefined)
        this.#db
          .prepare(
            `UPDATE release_reviews SET owner_attention = 'undeliverable' WHERE attempt_id = ?`,
          )
          .run(message.attempt_id);
    }
  }

  #cleanup(server: string, now: number) {
    this.#db
      .prepare(`DELETE FROM relay_items WHERE state <> 'pending' AND settled_at < ?`)
      .run(now - SETTLED_KEPT_MS);
    this.#db
      .prepare(
        `DELETE FROM relay_metadata AS m WHERE m.server = ? AND m.read_at < ?
           AND NOT EXISTS (SELECT 1 FROM relay_want w WHERE w.server = m.server AND w.thread_id = m.thread_id)
           AND NOT EXISTS (SELECT 1 FROM pr_links p WHERE p.delivery_server_id = m.server
             AND p.delivery_thread_id = m.thread_id AND p.pr_state = 'open')`,
      )
      .run(server, now - SETTLED_KEPT_MS);
  }

  #warnOnce(message: string, now: number) {
    for (const [known, at] of this.#warned) if (at <= now - 60 * 60_000) this.#warned.delete(known);
    if (this.#warned.has(message)) return;
    this.#warned.set(message, now);
    this.#warn(message);
  }

  // Least recently read first, so a list longer than one answer rotates.
  #want(server: string): string[] {
    return (
      this.#db
        .prepare(
          `SELECT w.thread_id AS id FROM relay_want w
           LEFT JOIN relay_metadata m ON m.server = w.server AND m.thread_id = w.thread_id
           WHERE w.server = ? ORDER BY COALESCE(m.read_at, 0), w.thread_id LIMIT ?`,
        )
        .all(server, MAX_READ) as { id: string }[]
    ).map((row) => row.id);
  }

  #items(server: string, fate: RelayedFate, now: number): RelayItem[] {
    const rows = this.#db
      .prepare(
        `SELECT seq, thread_id, kind, item_key, payload FROM relay_items
         WHERE server = ? AND state = 'pending' ORDER BY seq LIMIT ?`,
      )
      .all(server, SCAN_LIMIT) as ItemRow[];
    const drop = this.#db.prepare(
      `UPDATE relay_items SET state = 'superseded', settled_at = ? WHERE seq = ?`,
    );
    const items: RelayItem[] = [];
    for (const row of rows) {
      if (items.length === MAX_ITEMS) break;
      if (row.kind === "ticket") {
        const ticket = JSON.parse(row.payload) as { head: string; attemptId: string } | null;
        items.push({
          seq: row.seq,
          threadId: row.thread_id,
          kind: "ticket",
          key: row.item_key,
          ticket,
        });
        continue;
      }
      if (fate(row.item_key, server, row.thread_id) === "dropped") {
        drop.run(now, row.seq);
        continue;
      }
      const { text } = JSON.parse(row.payload) as { text: string };
      items.push({
        seq: row.seq,
        threadId: row.thread_id,
        kind: "message",
        messageId: row.item_key,
        text,
      });
    }
    return items;
  }
}

// Appended by the relayed executor; a later ticket for the same thread and key replaces an earlier
// one still waiting. A removal (`null`) never replaces a waiting item: that item writes the key
// anyway, and a removal judged from metadata read before it was queued must not erase it.
export function appendTicket(
  db: Database.Database,
  server: string,
  threadId: string,
  key: string,
  ticket: { head: string; attemptId: string } | null,
  now: number,
): void {
  db.transaction(() => {
    // A removal judged from metadata read before the newest ticket reached the thread (still pending,
    // or applied after that read; a read in the exchange that acks it comes after) would erase it.
    if (
      ticket === null &&
      db
        .prepare(
          `SELECT 1 FROM relay_items i WHERE i.server = ? AND i.thread_id = ? AND i.kind = 'ticket'
           AND i.item_key = ? AND i.payload <> 'null' AND (i.state = 'pending' OR (i.state = 'done'
             AND i.settled_at > COALESCE((SELECT m.read_at FROM relay_metadata m
               WHERE m.server = i.server AND m.thread_id = i.thread_id), 0)))`,
        )
        .get(server, threadId, key) !== undefined
    )
      return;
    db.prepare(
      `UPDATE relay_items SET state = 'superseded', settled_at = ?
       WHERE server = ? AND thread_id = ? AND kind = 'ticket' AND item_key = ? AND state = 'pending'`,
    ).run(now, server, threadId, key);
    db.prepare(
      `INSERT INTO relay_items (server, thread_id, kind, item_key, payload, state, created_at)
       VALUES (?, ?, 'ticket', ?, ?, 'pending', ?)`,
    ).run(server, threadId, key, JSON.stringify(ticket), now);
  })();
}

export function appendMessage(
  db: Database.Database,
  server: string,
  threadId: string,
  messageId: string,
  text: string,
  now: number,
): void {
  db.transaction(() => {
    db.prepare(
      `UPDATE relay_items SET state = 'superseded', settled_at = ?
       WHERE kind = 'message' AND item_key = ? AND state = 'pending'`,
    ).run(now, messageId);
    db.prepare(
      `INSERT INTO relay_items (server, thread_id, kind, item_key, payload, state, created_at)
       VALUES (?, ?, 'message', ?, ?, 'pending', ?)`,
    ).run(server, threadId, messageId, JSON.stringify({ text }), now);
    db.prepare(
      `UPDATE release_messages SET state = 'relayed', updated_at = ? WHERE message_id = ?`,
    ).run(now, messageId);
  })();
}
