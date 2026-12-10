import type Database from "better-sqlite3";
import { strings } from "../../strings.js";
import { readClaims } from "../claims.js";
import {
  DefiniteSpawnFailure,
  type Executor,
  type ObservationResult,
  type QueuedWait,
  type ReportedThread,
  type ServerId,
  type ServerSnapshot,
} from "../observation.js";
import { relaySnapshotSchema } from "./contract.js";
import { appendMessage, appendTicket } from "./control.js";

export const RELAY_STALE_MS = 3 * 60_000;

const EMPTY: ServerSnapshot = { threads: [], environments: [], projects: [] };

class Unavailable extends Error {
  constructor(what: string) {
    super(`${what} unavailable: not received from the server yet`);
    this.name = "Unavailable";
  }
}

const clock = (at: number) => new Date(at).toISOString().slice(11, 16);

// A server that calls in: everything is read from what it last sent, and everything for it waits
// in its outbox until it calls again.
export function createRelayedExecutor(
  db: Database.Database,
  serverId: ServerId,
  now: () => number = Date.now,
): Executor {
  const stored = () => {
    const row = db
      .prepare(`SELECT snapshot, waits, received_at FROM relay_peers WHERE server = ?`)
      .get(serverId) as { snapshot: string; waits: string; received_at: number } | undefined;
    if (row === undefined) return null;
    const snapshot = relaySnapshotSchema.parse(JSON.parse(row.snapshot));
    return {
      snapshot,
      waits: JSON.parse(row.waits) as Record<string, QueuedWait[]>,
      receivedAt: row.received_at,
    };
  };
  const fresh = () => {
    const last = stored();
    return last !== null && last.receivedAt >= now() - RELAY_STALE_MS ? last : null;
  };
  const refused = () => new DefiniteSpawnFailure(strings.relayedNoSpawn);
  return {
    serverId,
    startsTasks: false,
    // Threads it sent holding a claim, and the claimants and linked chats of open pull requests on
    // it, so that a read showing a claim withdrawn (or the thread gone) reaches the PR pass. A known
    // one whose project is no longer listed is reported with its pull request's repository.
    claimingThreads(): ReportedThread[] {
      const projects = fresh()?.snapshot.items.projects;
      if (projects === undefined) return [];
      const remotes = new Map(projects.map((project) => [project.projectId, project.gitRemoteUrl]));
      const rows = db
        .prepare(
          `SELECT m.thread_id, m.metadata, m.project_id, m.provider_id,
             COALESCE(
               (SELECT c.repo FROM pr_claimants c WHERE c.server_id = m.server
                 AND c.thread_id = m.thread_id ORDER BY c.repo, c.number LIMIT 1),
               (SELECT p.repo FROM pr_links p WHERE p.delivery_server_id = m.server
                 AND p.delivery_thread_id = m.thread_id AND p.pr_state = 'open'
                 ORDER BY p.repo, p.number LIMIT 1)) AS known_repo
           FROM relay_metadata m
           WHERE m.server = ? AND m.project_id IS NOT NULL AND m.provider_id IS NOT NULL`,
        )
        .all(serverId) as {
        thread_id: string;
        metadata: string | null;
        project_id: string;
        provider_id: string;
        known_repo: string | null;
      }[];
      return rows.flatMap((row): ReportedThread[] => {
        const reported = {
          threadId: row.thread_id,
          projectId: row.project_id,
          remoteUrl: remotes.get(row.project_id) ?? null,
          providerId: row.provider_id,
        };
        if (remotes.has(row.project_id))
          return row.known_repo !== null ||
            (row.metadata !== null && readClaims(JSON.parse(row.metadata)).length > 0)
            ? [reported]
            : [];
        return row.known_repo === null ? [] : [{ ...reported, repo: row.known_repo }];
      });
    },
    async send(threadId, text, signal, messageId) {
      signal.throwIfAborted();
      if (messageId === undefined) throw new Error("a relayed message needs its id");
      appendMessage(db, serverId, threadId, messageId, text, now());
      return "relayed";
    },
    async reviewTicket(threadId, key, change, signal) {
      signal.throwIfAborted();
      appendTicket(db, serverId, threadId, key, change, now());
    },
    async snapshot(): Promise<ObservationResult<ServerSnapshot>> {
      const last = stored();
      const at = now();
      if (last === null)
        return {
          observedAt: at,
          completeness: "failed",
          items: EMPTY,
          error: strings.relayNeverCalled,
        };
      if (last.receivedAt < at - RELAY_STALE_MS)
        return {
          observedAt: at,
          completeness: "failed",
          items: EMPTY,
          error: strings.relayStale(clock(last.receivedAt)),
        };
      return {
        observedAt: last.receivedAt,
        completeness: last.snapshot.completeness,
        items: last.snapshot.items,
        ...(last.snapshot.error === undefined ? {} : { error: last.snapshot.error }),
      };
    },
    // The ids asked become the threads the next answer asks the server to read.
    async readMetadata(threadIds) {
      const rows = db.transaction(() => {
        db.prepare(`DELETE FROM relay_want WHERE server = ?`).run(serverId);
        const want = db.prepare(
          `INSERT OR IGNORE INTO relay_want (server, thread_id) VALUES (?, ?)`,
        );
        for (const id of threadIds) want.run(serverId, id);
        return db
          .prepare(`SELECT thread_id, metadata FROM relay_metadata WHERE server = ? AND fresh = 1`)
          .all(serverId) as { thread_id: string; metadata: string | null }[];
      })();
      const known = new Set(rows.map((row) => row.thread_id));
      return {
        rows: rows.flatMap((row) =>
          row.metadata === null
            ? []
            : [{ threadId: row.thread_id, metadata: JSON.parse(row.metadata) as unknown }],
        ),
        unread: threadIds.filter((id) => !known.has(id)),
      };
    },
    async threadModel(threadId) {
      const row = db
        .prepare(`SELECT model FROM relay_metadata WHERE server = ? AND thread_id = ?`)
        .get(serverId, threadId) as { model: string | null } | undefined;
      if (row?.model == null) throw new Unavailable(`model of ${threadId}`);
      return row.model;
    },
    async projectRemote(projectId) {
      const project = fresh()?.snapshot.items.projects.find((p) => p.projectId === projectId);
      if (project === undefined) throw new Unavailable(`project ${projectId}`);
      return project.gitRemoteUrl;
    },
    async threadStatus(threadId) {
      const thread = fresh()?.snapshot.items.threads.find((t) => t.threadId === threadId);
      if (thread === undefined) throw new Unavailable(`status of ${threadId}`);
      return thread.status;
    },
    async queuedWaits(threadId) {
      const waits = fresh()?.waits[threadId];
      if (waits === undefined) throw new Unavailable(`queue of ${threadId}`);
      return waits;
    },
    async spawn() {
      throw refused();
    },
    async findSpawned() {
      return [];
    },
    async clearQueueAndStop() {
      throw refused();
    },
    async taskOutcome() {
      return null;
    },
  };
}
