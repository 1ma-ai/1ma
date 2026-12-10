import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { strings } from "../../strings.js";
import { DefiniteSpawnFailure, type Executor } from "../observation.js";
import { MIGRATIONS } from "../schema.js";
import { fakeExecutor, threadSummary } from "../test-helpers.js";
import { RelayCaller, markDirty, releaseDirtyWrites, writeMarked } from "./caller.js";
import {
  type Exchange,
  MAX_ITEMS,
  MAX_METADATA_BYTES,
  MAX_READ,
  METADATA_BUDGET_BYTES,
  exchangeSchema,
} from "./contract.js";
import {
  RelayControl,
  type RelayedFate,
  appendMessage,
  appendTicket,
  enrollRelayPeers,
  relayIdentity,
} from "./control.js";
import { createRelayedExecutor } from "./executor.js";

const TOKEN = "t".repeat(40);
const OTHER_TOKEN = "o".repeat(40);
const PEERS = new Map([
  ["mac", TOKEN],
  ["mini", OTHER_TOKEN],
]);
const send: RelayedFate = () => "send";

function database() {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

const count = (db: Database.Database, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

const exchange = (overrides: Partial<Exchange> = {}): Exchange => ({
  protocol: 1,
  server: "mac",
  token: TOKEN,
  control: null,
  snapshot: {
    observedAt: 1,
    completeness: "complete",
    items: { threads: [], environments: [], projects: [] },
  },
  metadata: { read: [], rows: [] },
  dirty: [],
  models: [],
  waits: [],
  acks: [],
  ...overrides,
});

// One control and one calling server, joined by a fetch that hands each request to the control.
function pair(options: { local?: Partial<Omit<Executor, "serverId">> } = {}) {
  let now = 1_000;
  let control = database();
  const caller = database();
  let relay = new RelayControl(control, () => now);
  const unlisted = new Set<string>();
  const metadata = new Map<string, unknown>();
  const sent: string[] = [];
  const missing = new Set<string>();
  const failing = new Set<string>();
  const tickets: Array<{ threadId: string; key: string; ticket: unknown }> = [];
  const hooks = { beforeAnswer: () => {}, loseAnswer: false, fate: send };
  const requests: Exchange[] = [];
  const fail = (threadId: string) => {
    if (missing.has(threadId)) throw Object.assign(new Error("thread not found"), { status: 404 });
    if (failing.has(threadId)) throw new Error("server busy");
  };
  const local = fakeExecutor("mac", {
    snapshot: async () => ({
      observedAt: now,
      completeness: "complete",
      items: {
        threads: [...metadata.keys()]
          .filter((threadId) => !unlisted.has(threadId))
          .map((threadId) => threadSummary({ threadId })),
        environments: [],
        projects: [],
      },
    }),
    readMetadata: async (ids) => ({
      rows: ids.flatMap((threadId) =>
        metadata.has(threadId) ? [{ threadId, metadata: metadata.get(threadId) }] : [],
      ),
      unread: [],
    }),
    async send(threadId, text) {
      fail(threadId);
      sent.push(`${threadId}:${text}`);
      return "queued";
    },
    ...options.local,
  });
  const warn = vi.fn();
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    expect(init?.redirect).toBe("error");
    const body = exchangeSchema.parse(JSON.parse(String(init?.body)));
    requests.push(body);
    hooks.beforeAnswer();
    const result = relay.exchange(body, PEERS, hooks.fate);
    if (hooks.loseAnswer) throw new Error("connection reset");
    return Response.json({ ok: true, result });
  });
  const calling = new RelayCaller({
    db: caller,
    local,
    thread: async (threadId) => {
      fail(threadId);
      return { projectId: "p", providerId: "codex" };
    },
    writeTicket: async (threadId, key, ticket) => {
      fail(threadId);
      tickets.push({ threadId, key, ticket });
    },
    fetch: fetch as typeof globalThis.fetch,
    now: () => now,
    warn,
  });
  const callWith = (signal: AbortSignal) =>
    calling.exchange({ server: "mac", url: "http://control", token: TOKEN }, signal);
  const call = () => callWith(new AbortController().signal);
  return {
    get control() {
      return control;
    },
    get relay() {
      return relay;
    },
    // Another control with its own database takes over at the same address.
    replaceControl(db = database()) {
      control = db;
      relay = new RelayControl(control, () => now);
    },
    caller,
    unlisted,
    metadata,
    sent,
    tickets,
    missing,
    failing,
    hooks,
    requests,
    warn,
    fetch,
    call,
    callWith,
    at: (value: number) => {
      now = value;
    },
    want: (ids: string[]) =>
      createRelayedExecutor(control, "mac", () => now).readMetadata(
        ids,
        new AbortController().signal,
      ),
    stored: (threadId: string) =>
      control
        .prepare(`SELECT metadata FROM relay_metadata WHERE server = 'mac' AND thread_id = ?`)
        .get(threadId) as { metadata: string | null } | undefined,
  };
}

const claim = { claims: [{ repo: "a/b", number: 1, branch: "f", claimedAt: 1 }] };

describe("relay control", () => {
  it("refuses a wrong token, an unknown name and another protocol before any write", () => {
    const db = database();
    const warn = vi.fn();
    const relay = new RelayControl(db, () => 1, warn);
    expect(relay.exchange(exchange({ token: OTHER_TOKEN }), PEERS, send)).toEqual({
      ok: false,
      refusal: "unauthorized",
    });
    expect(relay.exchange(exchange({ server: "linux" }), PEERS, send)).toEqual({
      ok: false,
      refusal: "unauthorized",
    });
    expect(relay.exchange(exchange({ protocol: 2 }), PEERS, send)).toEqual({
      ok: false,
      refusal: "protocol",
      supported: 1,
    });
    expect(warn.mock.calls).toEqual([["relay: mac speaks protocol 2, this server 1"]]);
    expect(count(db, "relay_peers")).toBe(0);
    expect(relay.exchange(exchange(), PEERS, send)).toMatchObject({ ok: true });
    expect(count(db, "relay_peers")).toBe(1);
  });

  it("settles only the calling server's own outstanding items", () => {
    const db = database();
    const relay = new RelayControl(db);
    appendTicket(db, "mini", "thr_x", "release.a/b#1", null, 1);
    const seq = (db.prepare(`SELECT seq FROM relay_items`).get() as { seq: number }).seq;
    relay.exchange(
      exchange({ control: relayIdentity(db), acks: [{ seq, result: "done" }] }),
      PEERS,
      send,
    );
    expect(db.prepare(`SELECT state FROM relay_items`).get()).toEqual({ state: "pending" });
  });

  it("keeps a recreated ticket when the ack of the removed one arrives late", () => {
    const db = database();
    const relay = new RelayControl(db, () => 10);
    appendTicket(db, "mac", "thr_x", "release.a/b#1", { head: "h1", attemptId: "a1" }, 1);
    const first = relay.exchange(exchange(), PEERS, send);
    appendTicket(db, "mac", "thr_x", "release.a/b#1", null, 2);
    appendTicket(db, "mac", "thr_x", "release.a/b#1", { head: "h2", attemptId: "a2" }, 3);
    const old = first.ok ? first.items[0]!.seq : 0;
    const answer = relay.exchange(
      exchange({ control: relayIdentity(db), acks: [{ seq: old, result: "done" }] }),
      PEERS,
      send,
    );
    expect(answer.ok && answer.items.map((item) => item.kind === "ticket" && item.ticket)).toEqual([
      { head: "h2", attemptId: "a2" },
    ]);
    expect(db.prepare(`SELECT state FROM relay_items WHERE seq = ?`).get(old)).toEqual({
      state: "superseded",
    });
  });

  it("lets no removal judged from metadata read earlier erase the ticket of a newer review", () => {
    const db = database();
    const relay = new RelayControl(db, () => 10);
    appendTicket(db, "mac", "thr_x", "release.a/b#1", { head: "h2", attemptId: "a2" }, 1);
    appendMessage(db, "mac", "thr_x", "m2", "findings of h2", 2);
    appendTicket(db, "mac", "thr_x", "release.a/b#1", null, 3);
    appendTicket(db, "mac", "thr_x", "release.a/b#1", null, 4);
    const answer = relay.exchange(exchange(), PEERS, send);
    expect(
      answer.ok && answer.items.map((item) => (item.kind === "ticket" ? item.ticket : item.text)),
    ).toEqual([{ head: "h2", attemptId: "a2" }, "findings of h2"]);
  });

  it("lets no removal judged from a read older than the newest applied ticket erase it", () => {
    let now = 10;
    const db = database();
    const relay = new RelayControl(db, () => now);
    const control = relayIdentity(db);
    const key = "release.a/b#1";
    const holding = (head: string) => ({
      metadata: {
        read: ["thr_x"],
        rows: [
          {
            threadId: "thr_x",
            projectId: "p",
            providerId: "codex",
            metadata: { [key]: { head, attemptId: `a_${head}` } },
          },
        ],
      },
    });
    const pendingRemovals = () =>
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM relay_items WHERE payload = 'null' AND state = 'pending'`,
        )
        .get() as { n: number };
    relay.exchange(exchange({ control, ...holding("h1") }), PEERS, send);
    now = 20;
    appendTicket(db, "mac", "thr_x", key, { head: "h2", attemptId: "a_h2" }, now);
    now = 30;
    const handed = relay.exchange(exchange({ control }), PEERS, send);
    const seq = handed.ok ? handed.items[0]?.seq : undefined;
    now = 40;
    relay.exchange(exchange({ control, acks: [{ seq: seq ?? 0, result: "done" }] }), PEERS, send);
    appendTicket(db, "mac", "thr_x", key, null, 41);
    expect(pendingRemovals()).toEqual({ n: 0 });
    now = 50;
    relay.exchange(exchange({ control, ...holding("h1") }), PEERS, send);
    appendTicket(db, "mac", "thr_x", key, null, 51);
    expect(pendingRemovals()).toEqual({ n: 1 });
  });

  it("forgets a model the caller could not read this time", async () => {
    const db = database();
    const relay = new RelayControl(db, () => 10);
    const rows = [{ threadId: "thr_a", projectId: "p", providerId: "acp", metadata: claim }];
    relay.exchange(
      exchange({
        metadata: { read: ["thr_a"], rows },
        models: [{ threadId: "thr_a", model: "gpt-6.2-sol" }],
      }),
      PEERS,
      send,
    );
    const executor = createRelayedExecutor(db, "mac", () => 10);
    const signal = new AbortController().signal;
    expect(await executor.threadModel("thr_a", signal)).toBe("gpt-6.2-sol");
    relay.exchange(exchange({ metadata: { read: ["thr_a"], rows } }), PEERS, send);
    await expect(executor.threadModel("thr_a", signal)).rejects.toThrow(/unavailable/);
  });

  it("reads a peer that starts calling in again from nothing it sent before", async () => {
    const db = database();
    const relay = new RelayControl(db, () => 10);
    enrollRelayPeers(db, ["mac"], 1);
    relay.exchange(exchange({ metadata: { read: ["thr_a"], rows: [] } }), PEERS, send);
    const executor = createRelayedExecutor(db, "mac", () => 10);
    const signal = new AbortController().signal;
    expect(await executor.readMetadata(["thr_a"], signal)).toEqual({ rows: [], unread: [] });
    enrollRelayPeers(db, ["mac"], 2);
    expect(await executor.readMetadata(["thr_a"], signal)).toEqual({ rows: [], unread: [] });
    enrollRelayPeers(db, [], 3);
    enrollRelayPeers(db, ["mac"], 4);
    expect(await executor.readMetadata(["thr_a"], signal)).toEqual({
      rows: [],
      unread: ["thr_a"],
    });
    expect((await executor.snapshot(signal)).error).toBe(strings.relayNeverCalled);
  });

  it("returns relayed messages to delivery when a peer stops calling in", () => {
    const db = database();
    enrollRelayPeers(db, ["mac"], 1);
    db.prepare(
      `INSERT INTO release_messages (message_id, attempt_id, server_id, thread_id, repo, pr, head_sha, kind,
         text, state, next_at, created_at, updated_at) VALUES ('m1', 'att', 'mac', 'thr_x', 'a/b', 1, 'h',
         'deployed', 'done', 'pending', 0, 1, 1)`,
    ).run();
    appendMessage(db, "mac", "thr_x", "m1", "done", 2);
    enrollRelayPeers(db, [], 7);
    expect(db.prepare(`SELECT state, attempts, next_at FROM release_messages`).get()).toEqual({
      state: "pending",
      attempts: 0,
      next_at: 7,
    });
    expect(db.prepare(`SELECT state FROM relay_items`).get()).toEqual({ state: "superseded" });
  });

  it("counts the metadata limits in UTF-8 bytes", () => {
    const row = (metadata: unknown) => ({
      threadId: "thr_a",
      projectId: "p",
      providerId: "x",
      metadata,
    });
    const cyrillic = { note: "ж".repeat(40_000) };
    expect(
      exchangeSchema.safeParse(exchange({ metadata: { read: ["thr_a"], rows: [row(cyrillic)] } }))
        .success,
    ).toBe(false);
    const near = { note: "x".repeat(MAX_METADATA_BYTES - 20) };
    const rows = Array.from({ length: METADATA_BUDGET_BYTES / MAX_METADATA_BYTES + 1 }, (_, i) => ({
      ...row(near),
      threadId: `thr_${i}`,
    }));
    expect(exchangeSchema.safeParse(exchange({ metadata: { read: [], rows } })).success).toBe(
      false,
    );
    expect(
      exchangeSchema.safeParse(exchange({ metadata: { read: [], rows: rows.slice(1) } })).success,
    ).toBe(true);
  });

  it("asks for the least recently read threads first when more than one answer holds", async () => {
    const t = pair();
    const ids = Array.from(
      { length: MAX_READ + 10 },
      (_, i) => `thr_${String(i).padStart(5, "0")}`,
    );
    await t.want(ids);
    const first = t.relay.exchange(exchange(), PEERS, send);
    const asked = first.ok ? first.want : [];
    expect(asked).toHaveLength(MAX_READ);
    t.at(2_000);
    t.relay.exchange(exchange({ metadata: { read: asked, rows: [] } }), PEERS, send);
    const second = t.relay.exchange(exchange(), PEERS, send);
    expect(second.ok && second.want.slice(0, 10)).toEqual(ids.slice(MAX_READ));
  });

  it("marks a relayed message sent at its ack, and a missing task undeliverable", () => {
    const db = database();
    let now = 5_000;
    const relay = new RelayControl(db, () => now);
    db.prepare(
      `INSERT INTO release_reviews (attempt_id, target_id, repo, pr, head_sha, attempt, model_index, repo_path,
         state, created_at, updated_at, retries, blockers_json, trailer_families)
       VALUES ('att', 'gh', 'a/b', 1, 'h', 1, 0, '/r', 'done', 1, 1, 0, '[]', '[]')`,
    ).run();
    for (const id of ["m1", "m2"])
      db.prepare(
        `INSERT INTO release_messages (message_id, attempt_id, server_id, thread_id, repo, pr, head_sha, kind,
           text, state, next_at, created_at, updated_at) VALUES (?, 'att', 'mac', 'thr_x', 'a/b', 1, 'h',
           'blockers', 'fix', 'pending', 0, 1, 1)`,
      ).run(id);
    appendMessage(db, "mac", "thr_x", "m1", "fix", 10);
    appendMessage(db, "mac", "thr_x", "m2", "fix", 10);
    const answer = relay.exchange(exchange(), PEERS, send);
    const [one, two] = answer.ok ? answer.items.map((item) => item.seq) : [];
    now = 9_000;
    relay.exchange(
      exchange({
        control: relayIdentity(db),
        acks: [
          { seq: one!, result: "done" },
          { seq: two!, result: "missing" },
        ],
      }),
      PEERS,
      send,
    );
    expect(
      db
        .prepare(`SELECT message_id, state, updated_at FROM release_messages ORDER BY message_id`)
        .all(),
    ).toEqual([
      { message_id: "m1", state: "sent", updated_at: 9_000 },
      { message_id: "m2", state: "undeliverable", updated_at: 9_000 },
    ]);
    expect(db.prepare(`SELECT owner_attention FROM release_reviews`).get()).toEqual({
      owner_attention: "undeliverable",
    });
  });
});

describe("relayed executor", () => {
  it("reports a server that never called in, and one that stopped calling", async () => {
    const db = database();
    let now = 1_000;
    const executor = createRelayedExecutor(db, "mac", () => now);
    const signal = new AbortController().signal;
    expect(await executor.snapshot(signal)).toMatchObject({
      completeness: "failed",
      error: strings.relayNeverCalled,
    });
    new RelayControl(db, () => now).exchange(exchange(), PEERS, send);
    expect(await executor.snapshot(signal)).toMatchObject({ completeness: "complete" });
    now = 1_000 + 3 * 60_000 + 1;
    expect((await executor.snapshot(signal)).completeness).toBe("failed");
    await expect(executor.queuedWaits("thr_x", signal)).rejects.toThrow(/unavailable/);
    await expect(executor.threadModel("thr_x", signal)).rejects.toThrow(/unavailable/);
    await expect(
      executor.spawn(
        {
          projectId: "p",
          providerId: "x",
          model: "m",
          prompt: "p",
          title: "t",
          label: { nonce: "n" },
        },
        signal,
      ),
    ).rejects.toBeInstanceOf(DefiniteSpawnFailure);
  });

  it("names the asked threads it has never received as unread", async () => {
    const t = pair();
    t.metadata.set("thr_a", claim);
    expect(await t.want(["thr_a", "thr_b"])).toEqual({ rows: [], unread: ["thr_a", "thr_b"] });
    await t.call();
    await t.call();
    expect(await t.want(["thr_a", "thr_b"])).toEqual({
      rows: [{ threadId: "thr_a", metadata: claim }],
      unread: [],
    });
  });
});

describe("relay caller", () => {
  it("brings a claim made before the first exchange, also of a thread no longer listed", async () => {
    const t = pair();
    t.metadata.set("thr_gone", claim);
    t.unlisted.add("thr_gone");
    markDirty(t.caller, "thr_gone", 1);
    expect(await t.call()).toBe("done");
    expect(t.requests[0]!.snapshot.items.threads).toEqual([]);
    expect(JSON.parse(t.stored("thr_gone")!.metadata!)).toEqual(claim);
    expect(count(t.caller, "relay_dirty")).toBe(0);
    expect(createRelayedExecutor(t.control, "mac", () => 1_000).claimingThreads?.()).toEqual([]);
  });

  it("keeps a thread marked while a write of its metadata runs, and after a restart reads it again", async () => {
    const t = pair();
    t.metadata.set("thr_a", { claims: [] });
    let finish = () => {};
    const writing = writeMarked(
      t.caller,
      "thr_a",
      () => 1,
      async () => {
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        t.metadata.set("thr_a", claim);
      },
    );
    await t.call();
    expect(count(t.caller, "relay_dirty")).toBe(1);
    // The plugin stops here, after the SDK took the write and before the mark after it.
    releaseDirtyWrites(t.caller);
    t.metadata.set("thr_a", claim);
    await t.call();
    expect(JSON.parse(t.stored("thr_a")!.metadata!)).toEqual(claim);
    expect(count(t.caller, "relay_dirty")).toBe(0);
    finish();
    await writing;
  });

  it("keeps a row over 64 KiB of UTF-8 marked, though it holds fewer characters", async () => {
    const t = pair();
    t.metadata.set("thr_big", { claims: [], note: "ж".repeat(40_000) });
    markDirty(t.caller, "thr_big", 1);
    expect(await t.call()).toBe("done");
    expect(t.requests[0]!.metadata.read).toEqual([]);
    expect(count(t.caller, "relay_dirty")).toBe(1);
  });

  it("applies the items of a control that took over, whatever it applied for the one before", async () => {
    const t = pair();
    appendMessage(t.control, "mac", "thr_a", "m_old", "from the old control", 1);
    await t.call();
    t.hooks.loseAnswer = true;
    await t.call();
    t.hooks.loseAnswer = false;
    t.replaceControl();
    appendMessage(t.control, "mac", "thr_b", "m_new", "from the new control", 1);
    await t.call();
    expect(t.sent).toEqual(["thr_a:from the old control", "thr_b:from the new control"]);
    expect(t.control.prepare(`SELECT state FROM relay_items`).get()).toEqual({ state: "pending" });
    await t.call();
    expect(t.control.prepare(`SELECT state FROM relay_items`).get()).toEqual({ state: "done" });
    expect(t.sent).toHaveLength(2);
  });

  it("sends nothing once the settings change while the exchange is being built, and applies nothing after", async () => {
    const changed = new AbortController();
    let release = () => {};
    let held = true;
    const t = pair({
      local: {
        snapshot: async () => {
          if (held)
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          held = false;
          return {
            observedAt: 1,
            completeness: "complete" as const,
            items: { threads: [], environments: [], projects: [] },
          };
        },
      },
    });
    appendMessage(t.control, "mac", "thr_a", "m1", "fix", 1);
    const running = t.callWith(changed.signal);
    changed.abort();
    release();
    await expect(running).rejects.toThrow();
    expect(t.fetch).not.toHaveBeenCalled();
    t.metadata.set("thr_b", claim);
    markDirty(t.caller, "thr_b", 1);
    const later = new AbortController();
    t.hooks.beforeAnswer = () => later.abort();
    await expect(t.callWith(later.signal)).rejects.toThrow();
    expect(t.sent).toEqual([]);
    expect(count(t.caller, "relay_dirty")).toBe(1);
    expect(count(t.caller, "relay_state")).toBe(0);
  });

  it("keeps a thread whose metadata is over 64 KiB marked and out of the exchange", async () => {
    const t = pair();
    t.metadata.set("thr_big", { claims: [], note: "x".repeat(MAX_METADATA_BYTES) });
    t.metadata.set("thr_a", claim);
    markDirty(t.caller, "thr_big", 1);
    markDirty(t.caller, "thr_a", 2);
    expect(await t.call()).toBe("done");
    expect(await t.call()).toBe("done");
    expect(t.requests[0]!.metadata.read).toEqual(["thr_a"]);
    expect(t.stored("thr_big")).toBeUndefined();
    expect(t.caller.prepare(`SELECT thread_id FROM relay_dirty`).all()).toEqual([
      { thread_id: "thr_big" },
    ]);
    expect(t.warn.mock.calls).toEqual([
      ["relay: metadata of thr_big is over 64 KiB and is not sent"],
    ]);
  });

  it("still hands items over when this server cannot list its tasks or read their metadata", async () => {
    const t = pair({
      local: {
        snapshot: async () => {
          throw new Error("listing timed out");
        },
        readMetadata: async () => {
          throw new Error("metadata timed out");
        },
      },
    });
    t.metadata.set("thr_a", claim);
    markDirty(t.caller, "thr_a", 1);
    appendMessage(t.control, "mac", "thr_a", "m1", "fix", 1);
    expect(await t.call()).toBe("done");
    expect(t.sent).toEqual(["thr_a:fix"]);
    expect(t.requests[0]).toMatchObject({
      snapshot: { completeness: "failed", error: "listing timed out" },
      metadata: { read: [], rows: [] },
    });
    expect(count(t.caller, "relay_dirty")).toBe(1);
  });

  it("keeps a thread marked when it changed again while its exchange was under way", async () => {
    const t = pair();
    t.metadata.set("thr_a", claim);
    markDirty(t.caller, "thr_a", 1);
    t.hooks.beforeAnswer = () => markDirty(t.caller, "thr_a", 1);
    await t.call();
    expect(count(t.caller, "relay_dirty")).toBe(1);
  });

  it("never lets a finding overtake its ticket, and passes a ticket of a missing task", async () => {
    const t = pair();
    for (let i = 0; i < 60; i += 1)
      if (i === 54 || i === 57)
        appendTicket(
          t.control,
          "mac",
          `thr_${i}`,
          `release.a/b#${i}`,
          { head: "h", attemptId: `a${i}` },
          i,
        );
      else appendMessage(t.control, "mac", `thr_${i === 55 ? 54 : i}`, `m${i}`, `text ${i}`, i);
    t.failing.add("thr_54");
    t.missing.add("thr_57");
    await t.call();
    await t.call();
    expect(t.sent.at(-1)).toBe("thr_53:text 53");
    expect(t.tickets).toEqual([]);
    t.failing.clear();
    await t.call();
    await t.call();
    expect(t.tickets.map((ticket) => ticket.threadId)).toEqual(["thr_54"]);
    expect(t.sent.slice(-4)).toEqual([
      "thr_54:text 55",
      "thr_56:text 56",
      "thr_58:text 58",
      "thr_59:text 59",
    ]);
  });

  it("hands items over in order, holds the rest behind a failing one, and passes a missing task", async () => {
    const t = pair();
    for (let i = 0; i < 60; i += 1)
      appendMessage(t.control, "mac", `thr_${i}`, `m${i}`, `text ${i}`, i);
    t.missing.add("thr_1");
    t.failing.add("thr_3");
    await t.call();
    expect(t.sent).toEqual(["thr_0:text 0", "thr_2:text 2"]);
    t.failing.clear();
    await t.call();
    expect(t.sent).toHaveLength(2 + MAX_ITEMS);
    expect(t.sent.slice(2, 4)).toEqual(["thr_3:text 3", "thr_4:text 4"]);
    await t.call();
    expect(t.sent).toHaveLength(59);
    expect(t.sent.at(-1)).toBe("thr_59:text 59");
  });

  it("keeps a receipt another control has not taken, however long this server talks to a new one", async () => {
    const t = pair();
    const first = t.control;
    appendMessage(first, "mac", "thr_a", "m1", "from the first control", 1);
    await t.call();
    t.replaceControl();
    await t.call();
    t.at(1_000 + 32 * 24 * 60 * 60_000);
    await t.call();
    t.replaceControl(first);
    await t.call();
    await t.call();
    expect(t.sent).toEqual(["thr_a:from the first control"]);
    expect(first.prepare(`SELECT state FROM relay_items`).get()).toEqual({ state: "done" });
  });

  it("applies an item once when the answer that carried its ack was lost", async () => {
    const t = pair();
    appendTicket(t.control, "mac", "thr_a", "release.a/b#1", { head: "h", attemptId: "a" }, 1);
    await t.call();
    t.hooks.loseAnswer = true;
    expect(await t.call()).toBe("failed");
    t.hooks.loseAnswer = false;
    await t.call();
    expect(t.tickets).toHaveLength(1);
    expect(t.control.prepare(`SELECT state FROM relay_items`).get()).toEqual({ state: "done" });
    expect(count(t.caller, "relay_dirty")).toBe(0);
  });

  it("applies an item once when a control hands it out again", async () => {
    const t = pair();
    appendTicket(t.control, "mac", "thr_a", "release.a/b#1", { head: "h", attemptId: "a" }, 1);
    let replay: Response | undefined;
    t.fetch.mockImplementationOnce(async (_url, init) => {
      const result = t.relay.exchange(
        exchangeSchema.parse(JSON.parse(String(init?.body))),
        PEERS,
        send,
      );
      replay = Response.json({ ok: true, result });
      return Response.json({ ok: true, result });
    });
    await t.call();
    t.fetch.mockImplementationOnce(async () => replay!);
    await t.call();
    expect(t.tickets).toHaveLength(1);
    expect(
      t.caller.prepare(`SELECT COUNT(*) AS n FROM relay_applied WHERE acked_at IS NULL`).get(),
    ).toEqual({
      n: 1,
    });
  });

  it("sends no answer for a thread this server could not read, and keeps it marked", async () => {
    const t = pair({
      local: { readMetadata: async (ids) => ({ rows: [], unread: [...ids] }) },
    });
    t.control
      .prepare(
        `INSERT INTO relay_metadata (server, thread_id, metadata, read_at) VALUES ('mac', 'thr_a', ?, 1)`,
      )
      .run(JSON.stringify(claim));
    markDirty(t.caller, "thr_a", 1);
    await t.call();
    expect(t.requests[0]!.metadata.read).toEqual([]);
    expect(JSON.parse(t.stored("thr_a")!.metadata!)).toEqual(claim);
    expect(count(t.caller, "relay_dirty")).toBe(1);
  });

  it("counts a refusal, another status and a broken answer as failed, logged once an hour", async () => {
    const t = pair();
    const answers = [
      () => Response.json({ ok: true, result: { ok: false, refusal: "not_relay" } }),
      () => Response.json({ ok: true, result: { ok: false, refusal: "protocol", supported: 2 } }),
      () => new Response("no", { status: 404 }),
      () => Response.json({ ok: true, result: { ok: true } }),
    ];
    for (const answer of answers) {
      t.fetch.mockImplementationOnce(async () => answer());
      expect(await t.call()).toBe("failed");
    }
    t.fetch.mockImplementationOnce(async () => new Response("no", { status: 404 }));
    await t.call();
    expect(t.warn.mock.calls.map(([message]) => message)).toEqual([
      "relay: the control server refused (not_relay)",
      "relay: the control server speaks protocol 2, this server 1",
      "relay: the control server answered HTTP 404",
      "relay: the control server's answer is not valid",
    ]);
  });
});

describe("relay migration", () => {
  it("keeps every release message in every earlier state", () => {
    const db = new Database(":memory:");
    const at = MIGRATIONS.findIndex((statement) =>
      statement.includes("RENAME TO release_messages_before_relay"),
    );
    for (const statement of MIGRATIONS.slice(0, at)) db.exec(statement);
    const states = ["pending", "sent", "queued", "failed_retrying", "undeliverable"];
    for (const [i, state] of states.entries())
      db.prepare(
        `INSERT INTO release_messages (message_id, attempt_id, server_id, thread_id, repo, pr, head_sha, kind,
           text, state, attempts, last_error, next_at, created_at, updated_at)
         VALUES (?, 'att', 'mac', 'thr', 'a/b', 1, 'h', 'blockers', 'text', ?, ?, 'e', 5, 6, 7)`,
      ).run(`m${i}`, state, i);
    const before = db.prepare(`SELECT * FROM release_messages ORDER BY message_id`).all();
    for (const statement of MIGRATIONS.slice(at)) db.exec(statement);
    expect(db.prepare(`SELECT * FROM release_messages ORDER BY message_id`).all()).toEqual(before);
  });
});
