import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { SERVER_COLUMNS, SERVER_LISTS, settleLocalName } from "./local-name.js";
import { MIGRATIONS } from "./schema.js";

function database(): Database.Database {
  const db = new Database(":memory:");
  for (const statement of MIGRATIONS) db.exec(statement);
  return db;
}

function seed(db: Database.Database, server: string, thread: string, n: number) {
  db.prepare(
    `INSERT INTO servers (id, last_attempt_at, completeness) VALUES (?, 1, 'complete')`,
  ).run(server);
  db.prepare(
    `INSERT INTO threads_seen (server_id, thread_id, project_id, provider_id, status, updated_at, observed_at)
     VALUES (?, ?, 'p', 'codex', 'idle', 1, 1)`,
  ).run(server, thread);
  db.prepare(
    `INSERT INTO works (id, version, source_kind, source_ref, server_id, thread_id, state, created_at, updated_at)
     VALUES (?, 1, 'chat', ?, ?, ?, 'idle', 1, 1)`,
  ).run(`w_${server}`, JSON.stringify({ serverId: server, threadId: thread }), server, thread);
  db.prepare(
    `INSERT INTO pr_links (repo, number, head_ref, head_sha, pr_state, pr_updated_at, delivery_server_id,
       delivery_thread_id, conflict_chat, branch_hint, observed_at)
     VALUES ('o/r', ?, 'b', 'h', 'open', 1, ?, ?, ?, ?, 1)`,
  ).run(n, server, thread, `${server}:${thread},other:thr_x`, `other:thr_y,${server}:${thread}`);
  db.prepare(
    `INSERT INTO pr_claim_choices (repo, number, head_sha, claimants, chosen, chosen_at)
     VALUES ('o/r', ?, 'h', ?, ?, 1)`,
  ).run(n, `${server}:${thread},other:thr_x`, `${server}:${thread}`);
  db.prepare(
    `INSERT INTO actions (id, kind, params, server_id, attempt, state, created_at, updated_at)
     VALUES (?, 'spawn_thread', '{}', ?, 1, 'bound', 1, 1)`,
  ).run(`a_${server}`, server);
  db.prepare(
    `INSERT INTO release_messages (message_id, attempt_id, server_id, thread_id, repo, pr, head_sha, kind,
       text, state, next_at, created_at, updated_at)
     VALUES (?, 'att', ?, ?, 'o/r', 1, 'h', 'blockers', 't', 'pending', 1, 1, 1)`,
  ).run(`m_${server}`, server, thread);
}

function names(db: Database.Database) {
  const one = (sql: string) => db.prepare(sql).all();
  return {
    servers: one("SELECT id FROM servers ORDER BY id"),
    seen: one("SELECT server_id FROM threads_seen ORDER BY server_id"),
    works: one("SELECT server_id, source_ref FROM works ORDER BY id"),
    links: one(
      "SELECT delivery_server_id, conflict_chat, branch_hint FROM pr_links ORDER BY number",
    ),
    choices: one("SELECT claimants, chosen FROM pr_claim_choices ORDER BY number"),
    actions: one("SELECT server_id FROM actions ORDER BY id"),
    messages: one("SELECT server_id FROM release_messages ORDER BY message_id"),
    local: one("SELECT name FROM local_server"),
  };
}

describe("settleLocalName", () => {
  it("starts with the legacy name and keeps it while the setting is empty", () => {
    const db = database();
    expect(settleLocalName(db, "mac")).toEqual({ name: "mac", refused: null, renamed: false });
  });

  it("moves every record of the old local name to the new one, references included", () => {
    const db = database();
    seed(db, "mac", "thr_a", 1);
    db.prepare(
      `INSERT INTO questions (id, key, kind, subject, expected_version, card, priority, state, created_at)
       VALUES ('q1', 'k1', 'pr_conflict', 'o/r#1', 'v', '{"chats":["mac:thr_a"]}', 1, 'open', 1),
              ('q2', 'k2', 'notice', 'other', 'v', '{}', 1, 'queued', 1)`,
    ).run();
    expect(settleLocalName(db, "linux")).toEqual({ name: "linux", refused: null, renamed: true });
    expect(names(db)).toEqual({
      servers: [{ id: "linux" }],
      seen: [{ server_id: "linux" }],
      works: [
        {
          server_id: "linux",
          source_ref: JSON.stringify({ serverId: "linux", threadId: "thr_a" }),
        },
      ],
      links: [
        {
          delivery_server_id: "linux",
          conflict_chat: "linux:thr_a,other:thr_x",
          branch_hint: "other:thr_y,linux:thr_a",
        },
      ],
      choices: [{ claimants: "linux:thr_a,other:thr_x", chosen: "linux:thr_a" }],
      actions: [{ server_id: "linux" }],
      messages: [{ server_id: "linux" }],
      local: [{ name: "linux" }],
    });
    expect(db.prepare("SELECT id, state FROM questions ORDER BY id").all()).toEqual([
      { id: "q1", state: "open" },
      { id: "q2", state: "queued" },
    ]);
    expect(settleLocalName(db, "linux")).toEqual({
      name: "linux",
      refused: null,
      renamed: false,
    });
  });

  it("refuses a name another server's records use and keeps the stored one", () => {
    const db = database();
    seed(db, "mac", "thr_a", 1);
    db.prepare(
      `INSERT INTO servers (id, last_attempt_at, completeness, last_error) VALUES ('linux', 1, 'failed', 'offline')`,
    ).run();
    const before = names(db);
    expect(settleLocalName(db, "linux")).toEqual({ name: "mac", refused: "linux", renamed: false });
    expect(names(db)).toEqual(before);
    const listed = database();
    listed
      .prepare(
        `INSERT INTO pr_links (repo, number, head_ref, head_sha, pr_state, pr_updated_at, branch_hint, observed_at)
         VALUES ('o/r', 1, 'b', 'h', 'open', 1, 'mac:thr_a,linux:thr_b', 1)`,
      )
      .run();
    expect(settleLocalName(listed, "linux")).toEqual({
      name: "mac",
      refused: "linux",
      renamed: false,
    });
    const chosen = database();
    chosen
      .prepare(
        `INSERT INTO pr_claim_choices (repo, number, head_sha, claimants, chosen, chosen_at)
         VALUES ('o/r', 1, 'h', 'mac:thr_a,west:thr_b', 'west:thr_b', 1)`,
      )
      .run();
    expect(settleLocalName(chosen, "west")).toEqual({
      name: "mac",
      refused: "west",
      renamed: false,
    });
  });

  it("keeps the old name when the follow-up of a rename fails, so the next start repeats both", () => {
    const db = database();
    seed(db, "mac", "thr_a", 1);
    expect(() =>
      settleLocalName(db, "west", () => {
        throw new Error("withdrawal failed");
      }),
    ).toThrow("withdrawal failed");
    expect(settleLocalName(db, "mac")).toEqual({ name: "mac", refused: null, renamed: false });
    let followed = 0;
    expect(settleLocalName(db, "west", () => (followed += 1))).toMatchObject({ renamed: true });
    expect(followed).toBe(1);
  });

  it("lists every column a migration names after servers", () => {
    const listed = new Set(SERVER_COLUMNS.map(([table, column]) => `${table}.${column}`));
    const found: string[] = [];
    for (const statement of MIGRATIONS) {
      const created = /^\s*CREATE TABLE (\w+)\s*\(([\s\S]*)\)/i.exec(statement);
      if (created) {
        const [, table, body] = created;
        if (table!.includes("server") && table !== "local_server") found.push(`${table}.id`);
        for (const line of body!.split(/,(?![^(]*\))/)) {
          const column = /^\s*(\w+)\s+(TEXT|INTEGER)/i.exec(line)?.[1];
          if (column?.includes("server")) found.push(`${table}.${column}`);
        }
      }
      const added = /^\s*ALTER TABLE (\w+) ADD COLUMN (\w+)/i.exec(statement);
      if (added?.[2]?.includes("server")) found.push(`${added[1]}.${added[2]}`);
    }
    expect(found.length).toBeGreaterThanOrEqual(SERVER_COLUMNS.length);
    expect(found.filter((column) => !listed.has(column))).toEqual([]);
    expect(SERVER_LISTS.map(([table, column]) => `${table}.${column}`)).toEqual([
      "pr_links.conflict_chat",
      "pr_links.branch_hint",
      "pr_claim_choices.claimants",
      "pr_claim_choices.chosen",
    ]);
  });
});
