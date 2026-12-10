import type Database from "better-sqlite3";

// Every column that holds a server name. `local-name.test.ts` fails when a migration adds a
// column or table named after servers that is not listed here.
export const SERVER_COLUMNS = [
  ["servers", "id"],
  ["threads_seen", "server_id"],
  ["works", "server_id"],
  ["pr_links", "delivery_server_id"],
  ["actions", "server_id"],
  ["release_messages", "server_id"],
] as const;
// Comma-separated `server:thread` lists.
export const SERVER_LISTS = [
  ["pr_links", "conflict_chat"],
  ["pr_links", "branch_hint"],
] as const;

export interface LocalName {
  readonly name: string;
  // The wanted name when the records could not take it.
  readonly refused: string | null;
}

function stored(db: Database.Database): string {
  const row = db.prepare("SELECT name FROM local_server WHERE id = 1").get() as
    | { name: string }
    | undefined;
  if (row === undefined) throw new Error("local_server row is missing");
  return row.name;
}

function relabel(item: string, from: string, to: string): string {
  return item.startsWith(`${from}:`) ? `${to}${item.slice(from.length)}` : item;
}

function inUse(db: Database.Database, name: string): boolean {
  const columns = SERVER_COLUMNS.some(
    ([table, column]) =>
      db.prepare(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(name) !== undefined,
  );
  const lists = SERVER_LISTS.some(
    ([table, column]) =>
      db
        .prepare(`SELECT 1 FROM ${table} WHERE ',' || ${column} LIKE '%,' || ? || ':%' LIMIT 1`)
        .get(name) !== undefined,
  );
  const sources =
    db
      .prepare(
        `SELECT 1 FROM works WHERE json_valid(source_ref) AND json_extract(source_ref, '$.serverId') = ? LIMIT 1`,
      )
      .get(name) !== undefined;
  return columns || lists || sources;
}

// The records name this server's own tasks with the name stored in `local_server`. When the
// setting asks for another name, every record moves to it in one transaction, unless another
// server's records already use it: then the stored name stays in effect.
export function settleLocalName(db: Database.Database, wanted: string): LocalName {
  return db.transaction((): LocalName => {
    const from = stored(db);
    if (from === wanted) return { name: from, refused: null };
    if (inUse(db, wanted)) return { name: from, refused: wanted };
    for (const [table, column] of SERVER_COLUMNS)
      db.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`).run(wanted, from);
    db.prepare(
      `UPDATE works SET source_ref = json_set(source_ref, '$.serverId', ?)
       WHERE json_valid(source_ref) AND json_extract(source_ref, '$.serverId') = ?`,
    ).run(wanted, from);
    for (const [table, column] of SERVER_LISTS) {
      const rows = db
        .prepare(`SELECT rowid AS id, ${column} AS list FROM ${table} WHERE ${column} IS NOT NULL`)
        .all() as Array<{ id: number; list: string }>;
      const update = db.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
      for (const row of rows) {
        const next = row.list
          .split(",")
          .map((item) => relabel(item, from, wanted))
          .join(",");
        if (next !== row.list) update.run(next, row.id);
      }
    }
    // A live card that names a chat by the old name is withdrawn; its kind asks again next pass
    // with the new name if the question still stands.
    db.prepare(
      `UPDATE questions SET state = 'stale' WHERE state IN ('queued', 'open')
       AND (key || ' ' || subject || ' ' || expected_version || ' ' || card) LIKE ?`,
    ).run(`%${from}:thr%`);
    db.prepare("UPDATE local_server SET name = ? WHERE id = 1").run(wanted);
    return { name: wanted, refused: null };
  })();
}
