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
  ["pr_claimants", "server_id"],
  ["pr_claimant_reads", "server_id"],
  ["relay_peers", "server"],
  ["relay_metadata", "server"],
  ["relay_want", "server"],
  ["relay_items", "server"],
  ["relay_enrolled", "server"],
] as const;
// Comma-separated `server:thread` lists.
export const SERVER_LISTS = [
  ["pr_links", "conflict_chat"],
  ["pr_links", "branch_hint"],
  ["pr_claim_choices", "claimants"],
  ["pr_claim_choices", "chosen"],
] as const;

export interface LocalName {
  readonly name: string;
  // The wanted name when the records could not take it.
  readonly refused: string | null;
  // The records moved to the new name in this call.
  readonly renamed: boolean;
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
// `renamed` runs inside the same transaction after the records moved.
export function settleLocalName(
  db: Database.Database,
  wanted: string,
  renamed: () => void = () => {},
): LocalName {
  return db.transaction((): LocalName => {
    const from = stored(db);
    if (from === wanted) return { name: from, refused: null, renamed: false };
    if (inUse(db, wanted)) return { name: from, refused: wanted, renamed: false };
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
    db.prepare("UPDATE local_server SET name = ? WHERE id = 1").run(wanted);
    renamed();
    return { name: wanted, refused: null, renamed: true };
  })();
}
