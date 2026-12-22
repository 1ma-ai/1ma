import { pins } from "../provision/install.mjs";
import { Watcher } from "./watch.mjs";
import { chmodSync, readdirSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { lifetime } from "../setup/links.mjs";
import { addToken, tokenFormat, validateProfile } from "./pool.mjs";
import { DatabaseSync } from "node:sqlite";
import { randomBytes } from "node:crypto";
import { forced, receipt } from "../provision/operations.mjs";
import { PurchaseRefused } from "../provision/hetzner.mjs";

const available = (order) => ["absent", "deleted", "rejected"].includes(order.state);
const week = 7 * 86400000;
export function operation(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error();
  const { op, company, requestId, cents, ...contact } = input;
  const fields = Object.keys(input).length;
  if (
    op === "promote" &&
    fields === 2 &&
    typeof input.runId === "string" &&
    /^[1-9][0-9]{0,18}$/.test(input.runId)
  )
    return { op, runId: input.runId };
  if (op === "alerts" && fields === 2 && Number.isSafeInteger(input.after) && input.after >= 0)
    return { op, after: input.after };
  if (["rollout", "list"].includes(op) && fields === 1) return { op };
  if (
    op === "add_token" &&
    fields === 2 &&
    typeof input.token === "string" &&
    tokenFormat.test(input.token)
  )
    return { op, token: input.token };
  if (["connect", "enrollment"].includes(op)) throw Error();
  if (typeof company !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(company)) throw Error();
  if (fields === 2 && ["status", "delete", "restore", "update", "rollback"].includes(op))
    return { op, company };
  if (
    op === "create" &&
    typeof requestId === "string" &&
    /^[a-zA-Z0-9_-]{8,64}$/.test(requestId) &&
    Number.isSafeInteger(cents) &&
    cents > 0
  )
    return {
      ...forced({ op: "connect", ...contact }),
      op,
      company,
      requestId,
      cents,
    };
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
    storage,
    register,
    install,
    apply,
    promote,
    canary,
    execute,
    access,
    desired,
    now = Date.now,
    telegramRequest = fetch,
  }) {
    if (!Number.isSafeInteger(cap) || cap < 1) throw Error("Invalid cap");
    if (desired) validateProfile(desired);
    Object.assign(this, {
      telegramRequest,
      cap,
      hosting,
      storage,
      register,
      install,
      apply,
      promote,
      canary,
      execute,
      access,
      desired,
      now,
    });
    this.db = new DatabaseSync(file);
    if (file !== ":memory:") chmodSync(file, 0o600);
    this.db.exec(`PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS tokens(bot INTEGER PRIMARY KEY,token TEXT UNIQUE,orderId TEXT UNIQUE);
 CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY,company TEXT NOT NULL,record TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS selection(id INTEGER PRIMARY KEY CHECK(id=1),pins TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS audit(actor TEXT,at INTEGER,company TEXT,op TEXT,result TEXT);
 CREATE INDEX IF NOT EXISTS by_company ON orders(company);`);
    const selected = this.db.prepare("SELECT pins FROM selection WHERE id=1").get();
    if (selected) this.desired = { ...desired, ...pins(JSON.parse(selected.pins)) };
    this.watcher = new Watcher(this);
  }
  async watch() {
    await Promise.all(this.fleet().map((order) => this.watcher.read(order)));
  }
  transaction(run) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const answer = run();
      this.db.exec("COMMIT");
      return answer;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  free() {
    return this.db
      .prepare("SELECT count(*) AS n FROM tokens WHERE orderId IS NULL AND token IS NOT NULL")
      .get().n;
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
  notify(order, code) {
    this.transaction(() => {
      this.save(order);
      this.watcher.open(order.company, [code]);
    });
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
  pruneReleases(store) {
    const keep = new Set([this.desired?.release]);
    for (const order of this.fleet()) {
      keep.add(order.release);
      if (order.previous) keep.add(order.previous.release);
    }
    for (const entry of readdirSync(store, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^[a-f0-9]{40}$/.test(entry.name) || keep.has(entry.name))
        continue;
      const path = join(store, entry.name);
      if (!lstatSync(join(path, "promotion.json"), { throwIfNoEntry: false })?.isFile()) continue;
      // promote seals its flat artifact directory read-only.
      chmodSync(path, 0o700);
      rmSync(path, { recursive: true });
    }
  }
  sessions = new Map();
  busy = new Map();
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
      if (op === "status") {
        answer.freeTokens = this.free();
        const current = this.get(company);
        if (current.state === "active" && current.pairCode) {
          answer.pairCode = current.pairCode;
          answer.username = current.username;
        }
      }
      code = answer.reason ?? answer.state ?? "ok";
      return answer;
    } finally {
      this.db.prepare("UPDATE audit SET result=? WHERE rowid=?").run(code, row);
    }
  }
  async closeWindow(order) {
    if (order.until === undefined) return;
    await this.hosting.https(order, false);
    delete order.until;
    if (order.state === "stopping" && this.get(order.company).restoreRequested)
      order.restoreRequested = true;
    this.save(order);
  }
  async issue(order) {
    if (order.until !== undefined) {
      if (this.now() < order.until) return { reason: "link_active" };
      await this.closeWindow(order);
    }
    // Persist before any external write, including a lost firewall response.
    order.until = this.now() + lifetime * 1000;
    this.save(order);
    try {
      await this.hosting.https(order, true);
      order.until = this.now() + lifetime * 1000;
      this.save(order);
      const input = forced({ op: "key_link" });
      const result = receipt(input, await this.execute(order, input));
      delete order.pollAt;
      delete order.linkFailures;
      this.save(order);
      return result;
    } catch {
      order.until = this.now();
      order.linkFailures = (order.linkFailures ?? 0) + 1;
      if (order.linkFailures === 3) {
        delete order.pollAt;
        this.notify(order, "setup.unavailable");
      } else this.save(order);
      throw Error("Setup unavailable");
    }
  }
  async poll(order) {
    order.pollAt = this.now() + 60000;
    this.save(order);
    if (order.pairCode) {
      const check = forced({ op: "enrollment" });
      const result = receipt(check, await this.execute(order, check));
      if (result.enrolled) delete order.pairCode;
      else order.pairCode = result.pairCode;
      this.save(order);
    }
    if (!order.pairCode) await this.issue(order);
  }
  async rollout() {
    if (this.rolling || this.promoting) return { reason: "busy" };
    const active = this.fleet().filter((o) => o.state === "active");
    const pilot = active.find((o) => o.company === this.canary);
    if (!pilot) return { reason: "canary_unavailable" };
    this.rolling = true;
    const results = [];
    try {
      for (const row of [pilot, ...active.filter((o) => o !== pilot)]) {
        const { company } = row;
        const order = this.get(company);
        const answer =
          order.generation !== row.generation
            ? { reason: "inactive" }
            : await this.remote(order, { op: "update" });
        results.push({ company, result: answer.reason ?? answer.result });
        if (answer.reason) return { results, reason: answer.reason };
      }
      return { results };
    } finally {
      this.rolling = false;
    }
  }
  async changeRelease(order, op) {
    const target = op === "rollback" ? order.previous : this.desired;
    if (!target) return { reason: op === "rollback" ? "no_previous" : "no_release" };
    if (
      op === "update" &&
      order.release === target.release &&
      order.serviceDigest === target.serviceDigest &&
      order.workerDigest === target.workerDigest
    )
      return { result: "skipped" };
    await this.closeWindow(order);
    this.sessions.get(order.generation)?.close();
    this.sessions.delete(order.generation);
    const answer = await this.apply(order, pins(target), op);
    if (answer.reason) return answer;
    if (answer.result !== (op === "update" ? "updated" : "rolled_back")) throw Error();
    if (op === "update") order.previous = pins(order);
    else {
      delete order.previous;
      order.paused = true;
    }
    Object.assign(order, pins(target));
    this.save(order);
    return answer;
  }
  async remote(order, input) {
    const { company, generation } = order;
    if (order.state !== "active") return status(order, "inactive");
    if (this.busy.has(company)) return status(order, "busy");
    if (input.op !== "enrollment") this.watcher.pending.delete(company);
    this.busy.set(company, input.op);
    const state = input.op === "status" ? { vm: "unknown" } : {};
    try {
      if (input.op === "enrollment" && order.until <= this.now()) {
        await this.closeWindow(order);
        return status(order);
      }
      const vm = await this.hosting.find(order);
      if (!vm || vm.id !== order.vm || vm.ip !== order.ip || !order.hostKey) throw Error();
      if (input.op === "status" && ["running", "off", "starting", "stopping"].includes(vm.status))
        state.vm = vm.status;
      if (vm.status !== "running") throw Error();
      if (input.op === "key_link") {
        if (order.pairCode) return status(order, "not_enrolled");
        if (order.linkFailures >= 3) {
          delete order.linkFailures;
          order.pollAt = this.now() + 60000;
        }
        return { ...status(order), ...(await this.issue(order)) };
      }
      if (input.op === "enrollment") {
        await this.poll(order);
        return status(order);
      }
      if (["update", "rollback"].includes(input.op))
        return { ...status(order), ...(await this.changeRelease(order, input.op)) };
      if (["change_responsible", "recover_data"].includes(input.op) && order.until !== undefined) {
        await this.closeWindow(order);
      }
      if (input.op === "recover_data") {
        this.sessions.get(generation)?.close();
        this.sessions.delete(generation);
      }
      const body = forced(
        input.op === "restore_settings"
          ? { ...input, settings: order.settings, template: order.template }
          : input,
      );
      const response = receipt(body, await this.execute(order, body));
      if (body.op === "recover_data" && response.ok) {
        delete order.pairCode;
        delete order.pollAt;
      }
      if (
        body.op === "pause" ||
        body.op === "resume" ||
        (body.op === "recover_data" && response.ok)
      ) {
        order.paused = body.op !== "resume";
        this.save(order);
      }
      if (body.op === "change_responsible") {
        delete order.linkFailures;
        order.pairCode = response.pairCode;
        order.pollAt = this.now() + 60000;
        this.save(order);
      }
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
    if (op === "promote") {
      if (this.rolling || this.promoting) return { reason: "busy" };
      this.promoting = true;
      try {
        const profile = await this.promote(input.runId);
        const selected = pins(profile);
        this.db
          .prepare("INSERT OR REPLACE INTO selection VALUES(1,?)")
          .run(JSON.stringify(selected));
        this.desired = profile;
        return { release: selected.release };
      } catch {
        return { reason: "release_invalid" };
      } finally {
        this.promoting = false;
      }
    }
    if (op === "rollout") return this.rollout();
    if (op === "alerts") return { alerts: this.watcher.alerts(input.after) };
    if (op === "list")
      return { companies: this.fleet().map((o) => status(o)), freeTokens: this.free() };
    if (op === "add_token") {
      await addToken(this.db, input.token, this.telegramRequest);
      return { freeTokens: this.free() };
    }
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
      this.watcher.pending.delete(company);
      order.beforeStop = order.state;
      order.state = "stopping";
      this.notify(order, "server.deleting");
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
  async create({ company, requestId, cents, phone, timezone }) {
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
    if (!this.free()) return status(initial, "no_token");
    const order = {
      ...this.desired,
      phone,
      timezone,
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
    order.orderedAt = this.now();
    const reason = this.transaction(() => {
      if (!this.free()) return "no_token";
      const added = this.db
        .prepare("INSERT OR IGNORE INTO orders VALUES(?,?,?)")
        .run(requestId, company, JSON.stringify(order));
      if (!added.changes) return "request_conflict";
      this.db
        .prepare(
          "UPDATE tokens SET orderId=? WHERE bot=(SELECT bot FROM tokens WHERE orderId IS NULL AND token IS NOT NULL LIMIT 1)",
        )
        .run(requestId);
    });
    if (reason) return status(current, reason);
    try {
      const vm = await this.hosting.create(order, prepared);
      if (this.get(order.company).state === "buying") this.accept(order, vm);
    } catch (error) {
      if (error instanceof PurchaseRefused && this.get(company).state === "buying") {
        order.state = "rejected";
        delete order.phone;
        this.transaction(() => {
          this.db.prepare("UPDATE tokens SET orderId=NULL WHERE orderId=?").run(requestId);
          this.save(order);
        });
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
  async removeBackup(order) {
    if (!order.backup) return;
    await this.storage.remove(order);
    delete order.backup;
    this.save(order);
  }
  async advance(order) {
    if (this.inFlight.has(order.requestId)) return;
    this.inFlight.add(order.requestId);
    try {
      if (
        order.state === "buying" &&
        !order.unconfirmed &&
        this.now() - (order.orderedAt ?? 0) >= 900000
      ) {
        order.unconfirmed = true;
        this.notify(order, "provision.unconfirmed");
      }
      if (order.state === "stopping") await this.closeWindow(order);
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
        await this.removeBackup(order);
        order.state = "deleted";
        delete order.pairCode;
        delete order.username;
        delete order.phone;
        this.transaction(() => {
          this.db.prepare("UPDATE tokens SET token=NULL WHERE orderId=?").run(order.requestId);
          this.save(order);
        });
        return;
      }
      if (!vm || vm.id !== order.vm || vm.ip !== order.ip) throw Error();
      if (this.get(order.company).state !== order.state) return;
      switch (order.state) {
        case "installing": {
          if (!order.zone || !order.phone || this.now() - order.started > 900000) {
            order.state = "failed";
            break;
          }
          const hostKey = await this.register(order);
          if (!hostKey) return;
          await this.hosting.dns(order, true);
          order.hostKey = hostKey;
          order.state = "provisioning";
          this.save(order);
          try {
            const { token: bot } = this.db
              .prepare("SELECT token FROM tokens WHERE orderId=?")
              .get(order.requestId);
            if (this.storage) {
              order.backup = this.storage.reserve();
              this.save(order);
              order.backup = await this.storage.create(order);
              this.save(order);
            }
            await this.install(order, {
              backup: order.backup,
              company: order.company,
              host: order.generation + "." + order.zone,
              policy: order.policy,
              bot,
            });
            const connect = forced({
              op: "connect",
              phone: order.phone,
              ...(order.timezone !== undefined && { timezone: order.timezone }),
            });
            const pairing = receipt(connect, await this.execute(order, connect));
            Object.assign(order, pairing, { pollAt: this.now() + 60000 });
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
          if (order.state !== "removing") {
            order.state = "removing";
            this.notify(order, "server.removing");
          }
          await this.removeBackup(order);
          if (order.zone) await this.hosting.dns(order, false);
          await this.hosting.remove(order);
          return;
        default:
          return;
      }
      delete order.phone;
      if (order.state === "failed" && !order.beforeStop) this.notify(order, "provision.failed");
      else this.save(order);
    } finally {
      this.inFlight.delete(order.requestId);
    }
  }
  inFlight = new Set();
  async tick() {
    await Promise.all(
      this.fleet().map(async (order) => {
        if (order.state === "failed") return;
        if (order.state === "active") {
          if (order.until <= this.now() || order.pollAt <= this.now())
            await this.remote(order, { op: "enrollment" });
          return;
        }
        try {
          await this.advance(order);
        } catch {
          console.error("Company reconciliation failed");
        }
      }),
    );
  }
}
