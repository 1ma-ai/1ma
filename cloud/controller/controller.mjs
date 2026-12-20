import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { forced, receipt } from "../provision/operations.mjs";
import { PurchaseRefused } from "../provision/hetzner.mjs";

const available = (order) => ["absent", "deleted", "rejected"].includes(order.state);
const week = 7 * 86400000;
export function operation(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error();
  const { op, company, requestId, cents } = input;
  const fields = Object.keys(input).length;
  if (op === "list" && fields === 1) return { op };
  if (typeof company !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(company)) throw Error();
  if (fields === 2 && ["status", "delete", "restore"].includes(op)) return { op, company };
  if (
    fields === 4 &&
    op === "create" &&
    typeof requestId === "string" &&
    /^[a-zA-Z0-9_-]{8,64}$/.test(requestId) &&
    Number.isSafeInteger(cents) &&
    cents > 0
  )
    return { op, company, requestId, cents };
  if (op === "restore_settings") {
    if (fields !== 2) throw Error();
    return { op, company };
  }
  const { company: target, ...args } = input;
  if (op === "diagnostics" && fields === 2) args.lines = 10;
  return { company: target, ...forced(args) };
}
function status({ company, state, cents, removeAt }, reason) {
  return {
    company,
    state,
    size: "CX33",
    cents,
    ...(removeAt ? { removeAt } : {}),
    ...(reason ? { reason } : {}),
  };
}

export class Controller {
  constructor({
    file,
    cap = 5,
    hosting,
    register,
    install,
    execute,
    access,
    desired,
    now = Date.now,
  }) {
    if (!Number.isSafeInteger(cap) || cap < 1) throw Error("Invalid cap");
    Object.assign(this, { cap, hosting, register, install, execute, access, desired, now });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,company TEXT NOT NULL,record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS audit(actor TEXT,at INTEGER,company TEXT,op TEXT,result TEXT);
 CREATE INDEX IF NOT EXISTS by_company ON orders(company);`);
  }
  close() {
    for (const session of this.sessions.values()) session.close();
    this.db.close();
  }
  get(company) {
    const row = this.db
      .prepare("SELECT record FROM orders WHERE company=? ORDER BY rowid DESC LIMIT 1")
      .get(company);
    return row ? JSON.parse(row.record) : { company, state: "absent" };
  }
  save(order) {
    this.db
      .prepare("UPDATE orders SET record=? WHERE id=?")
      .run(JSON.stringify(order), order.requestId);
  }
  fleet() {
    return this.db
      .prepare(
        "SELECT record FROM orders WHERE rowid IN (SELECT MAX(rowid) FROM orders GROUP BY company) ORDER BY company",
      )
      .all()
      .map((row) => JSON.parse(row.record))
      .filter((o) => !available(o));
  }
  sessions = new Map();
  busy = new Set();
  async request(input) {
    let args;
    try {
      args = operation(input);
    } catch {
      this.db
        .prepare("INSERT INTO audit VALUES(?,?,?,?,?)")
        .run("owner-plugin", this.now(), null, "invalid", "refused");
      throw Error();
    }
    const { op, company } = args;
    const row = this.db
      .prepare("INSERT INTO audit VALUES(?,?,?,?,?)")
      .run("owner-plugin", this.now(), company ?? null, op, "pending").lastInsertRowid;
    let code = "failed";
    try {
      const answer = await this.dispatch(args);
      code = answer.reason ?? answer.state ?? "ok";
      return answer;
    } finally {
      this.db.prepare("UPDATE audit SET result=? WHERE rowid=?").run(code, row);
    }
  }
  async remote(order, input) {
    const { company, generation } = order;
    if (order.state !== "active") return status(order, "inactive");
    if (this.busy.has(company)) return status(order, "busy");
    this.busy.add(company);
    const state = input.op === "status" ? { vm: "unknown" } : {};
    try {
      const vm = await this.hosting.find(order);
      if (!vm || vm.id !== order.vm || vm.ip !== order.ip || !order.hostKey) throw Error();
      if (input.op === "status" && ["running", "off", "starting", "stopping"].includes(vm.status))
        state.vm = vm.status;
      if (vm.status !== "running") throw Error();
      const body = forced(
        input.op === "restore_settings"
          ? { ...input, settings: order.settings, template: order.template }
          : input,
      );
      const response = receipt(body, await this.execute(order, body));
      if (body.op === "access") {
        this.sessions.get(generation)?.close();
        const session = await this.access(order);
        this.sessions.set(generation, session);
        return { ...status(order), port: session.port, expiresAt: session.expiresAt };
      }
      return { ...status(order), ...state, ...response };
    } catch {
      return { ...status(order, "unavailable"), ...state };
    } finally {
      this.busy.delete(company);
    }
  }
  async dispatch({ company, ...input }) {
    const { op } = input;
    if (op === "list") return this.fleet().map((o) => status(o));
    const order = this.get(company);
    if (op === "status") {
      if (order.state === "active") return this.remote(order, input);
      if (available(order)) order.cents = await this.hosting.price();
      return status(order);
    }
    if (op === "create") return this.create({ company, ...input });
    if (!["delete", "restore"].includes(op)) return this.remote(order, input);
    if (this.busy.has(company)) return status(order, "busy");
    if (op === "delete" && ["active", "failed"].includes(order.state)) {
      this.sessions.get(order.generation)?.close();
      this.sessions.delete(order.generation);
      order.beforeStop = order.state;
      order.state = "stopping";
      this.save(order);
      await this.advance(order);
    } else if (op === "restore" && ["stopping", "off"].includes(order.state)) {
      if (order.state === "stopping") {
        order.restoreRequested = true;
        this.save(order);
        return status(order);
      }
      if (this.now() >= order.removeAt) return status(order, "expired");
      order.state = "restoring";
      delete order.removeAt;
      this.save(order);
      await this.advance(order);
    }
    return status(this.get(company));
  }
  async create({ company, requestId, cents }) {
    const initial = this.get(company);
    const prior = this.db.prepare("SELECT record FROM orders WHERE id=?").get(requestId);
    if (prior) {
      const saved = JSON.parse(prior.record);
      return saved.company === company && saved.cents === cents
        ? status(saved, saved.state === "rejected" ? "provider_refused" : undefined)
        : status(initial, "request_conflict");
    }
    if (!available(initial)) return status(initial);
    if (!this.desired) return status(initial, "no_release");
    if (this.fleet().length >= this.cap) return status(initial, "cap");
    const order = {
      ...this.desired,
      company,
      requestId,
      cents,
      generation: randomBytes(16).toString("hex"),
      state: "buying",
    };
    const prepared = await this.hosting.prepare(order);
    const ids = await this.hosting.inventory();
    const quote = await this.hosting.price();
    if (quote !== cents) return status({ ...initial, cents: quote }, "price_changed");
    // No await between the final fleet check and durable reservation. Count even
    // purchases whose VM id is still unknown after a lost response.
    const current = this.get(company);
    if (current.requestId !== initial.requestId || current.state !== initial.state)
      return status(current);
    const fleet = this.fleet();
    for (const entry of fleet) ids.add(entry.vm ?? entry.generation);
    if (ids.size >= this.cap) return status(current, "cap");
    const added = this.db
      .prepare("INSERT OR IGNORE INTO orders VALUES(?,?,?)")
      .run(requestId, company, JSON.stringify(order));
    if (!added.changes) return status(current, "request_conflict");
    try {
      const vm = await this.hosting.create(order, prepared);
      if (this.get(order.company).state === "buying") this.accept(order, vm);
    } catch (error) {
      if (error instanceof PurchaseRefused && this.get(company).state === "buying") {
        order.state = "rejected";
        this.save(order);
        return status(order, "provider_refused");
      }
      // Only the generation lookup may resolve an ambiguous purchase.
    }
    return status(this.get(company));
  }
  accept(order, vm) {
    Object.assign(order, { vm: vm.id, ip: vm.ip, state: "installing", started: this.now() });
    this.save(order);
  }
  async advance(order) {
    if (this.inFlight.has(order.requestId)) return;
    this.inFlight.add(order.requestId);
    try {
      const vm = await this.hosting.find(order);
      if (order.state === "buying") {
        if (
          vm &&
          this.get(order.company).requestId === order.requestId &&
          this.get(order.company).state === "buying"
        )
          this.accept(order, vm);
        return;
      }
      if (order.state === "removing" && !vm && !(await this.hosting.exists(order))) {
        order.state = "deleted";
        this.save(order);
        return;
      }
      if (!vm || vm.id !== order.vm || vm.ip !== order.ip) throw Error();
      if (this.get(order.company).state !== order.state) return;
      switch (order.state) {
        case "installing": {
          if (this.now() - order.started > 900000) {
            order.state = "failed";
            break;
          }
          const hostKey = await this.register(order);
          if (!hostKey) return;
          order.hostKey = hostKey;
          order.state = "provisioning";
          this.save(order);
          try {
            await this.install(order);
            order.state = "active";
          } catch {
            order.state = "failed";
          }
          break;
        }
        case "provisioning":
          order.state = "failed";
          break;
        case "stopping":
          if (vm.status === "running") await this.hosting.power(order, false);
          if (vm.status !== "off") return;
          if (this.get(order.company).restoreRequested) {
            order.state = "restoring";
            delete order.restoreRequested;
            this.save(order);
            await this.hosting.power(order, true);
            return;
          } else {
            order.state = "off";
            order.removeAt = this.now() + week;
          }
          break;
        case "restoring":
          if (vm.status === "off") await this.hosting.power(order, true);
          if (vm.status !== "running") return;
          order.state = order.beforeStop;
          break;
        case "removing":
        case "off":
          if (this.now() < order.removeAt) return;
          if (vm.status !== "off") throw Error();
          order.state = "removing";
          this.save(order);
          await this.hosting.remove(order);
          return;
        default:
          return;
      }
      this.save(order);
    } finally {
      this.inFlight.delete(order.requestId);
    }
  }
  inFlight = new Set();
  async tick() {
    for (const snapshot of this.fleet()) {
      const order = this.get(snapshot.company);
      if (["active", "failed"].includes(order.state)) continue;
      try {
        await this.advance(order);
      } catch {
        console.error("Company reconciliation failed");
      }
    }
  }
}
