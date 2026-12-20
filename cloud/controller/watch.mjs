import { receipt } from "../provision/operations.mjs";

export class Watcher {
  pending = new Map();

  constructor(controller) {
    this.controller = controller;
    controller.db.exec(`
      CREATE TABLE IF NOT EXISTS samples (
        generation TEXT PRIMARY KEY, misses INTEGER NOT NULL, latest INTEGER NOT NULL, opened INTEGER
      );
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY, company TEXT NOT NULL, state TEXT NOT NULL, since INTEGER NOT NULL, checks TEXT NOT NULL
      );
    `);
  }

  alerts(after) {
    return this.controller.db
      .prepare("SELECT * FROM alerts WHERE id>? ORDER BY id LIMIT 20")
      .all(after)
      .map((row) => ({ ...row, checks: JSON.parse(row.checks) }));
  }

  async read(order) {
    const { company, generation } = order;
    const c = this.controller;
    const operation = c.busy.get(company);
    if (
      order.state !== "active" ||
      (operation && operation !== "enrollment") ||
      this.pending.has(company)
    )
      return;
    // An owner operation starting during SSH invalidates this sample, even if it
    // also finishes before SSH returns. Owner calls never wait for the reader.
    const token = {};
    this.pending.set(company, token);
    let sample;
    try {
      const input = { op: "status" };
      sample = receipt(input, await c.execute(order, input)).health;
    } catch {
      sample = "unknown";
    }
    if (this.pending.get(company) !== token) return;
    this.pending.delete(company);
    const current = c.get(company);
    if (current.generation !== generation || current.state !== "active") return;
    c.transaction(() => this.record(order, sample));
  }

  open(company, checks) {
    return this.controller.db
      .prepare("INSERT INTO alerts(company,state,since,checks) VALUES(?,'open',?,?)")
      .run(company, Math.floor(this.controller.now() / 1000), JSON.stringify(checks))
      .lastInsertRowid;
  }

  record({ company, generation }, sample) {
    const { db, now } = this.controller;
    const time = Math.floor(now() / 1000);
    const prior = db.prepare("SELECT * FROM samples WHERE generation=?").get(generation);
    let { misses, latest, opened } = prior ?? { misses: 0, latest: -1, opened: null };
    const checks = [];
    let recovered = false;
    if (sample === "unknown" || sample.time > time + 180) {
      if (++misses >= 3) checks.push("health.unavailable");
    } else {
      misses = 0;
      if (time - sample.time > 180) checks.push("health.stale");
      else if (sample.overall === "red") {
        for (const [name, { code }] of Object.entries(sample.checks)) {
          if (!["ok", "unknown", "starting", "paused"].includes(code))
            checks.push(name + "." + code);
        }
        if (!checks.length) checks.push("health.red");
      } else recovered = sample.time > latest;
      latest = Math.max(latest, sample.time);
    }
    if (checks.length) {
      const known =
        opened === null
          ? []
          : JSON.parse(db.prepare("SELECT checks FROM alerts WHERE id=?").get(opened).checks);
      if (checks.some((check) => !known.includes(check))) opened = this.open(company, checks);
    } else if (opened !== null && recovered) {
      db.prepare(
        "INSERT INTO alerts(company,state,since,checks) SELECT company,'closed',since,checks FROM alerts WHERE id=?",
      ).run(opened);
      opened = null;
    }
    db.prepare("INSERT OR REPLACE INTO samples VALUES(?,?,?,?)").run(
      generation,
      misses,
      latest,
      opened,
    );
  }
}
