import { setTimeout as sleep } from "node:timers/promises";
import { isIPv4 } from "node:net";
import { cloudInit } from "./init.mjs";

const primary = "nbg1";
const fallback = "fsn1";
const type = "cx33";
function cents(item, location) {
  const net = item.prices.find((p) => p.location === location).price_monthly.net;
  if (!/^\d{1,4}(?:\.\d{1,2}0*)?$/.test(net)) throw Error("Unexpected price");
  return Math.round(Number(net) * 100);
}
function identity(server) {
  const ip = server.public_net.ipv4.ip;
  if (!Number.isSafeInteger(server.id) || !isIPv4(ip)) throw Error();
  return { id: server.id, ip, status: server.status };
}

export class PurchaseRefused extends Error {}

export class Hetzner {
  constructor(config, call) {
    this.config = config;
    this.call =
      call ??
      (async (path, body, method = body ? "POST" : "GET") => {
        const response = await fetch("https://api.hetzner.cloud/v1" + path, {
          method,
          headers: {
            authorization: "Bearer " + config.hosting,
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: AbortSignal.timeout(20000),
        });
        if (response.status === 404 && method === "GET" && /^\/servers\/\d+$/.test(path))
          return { server: null };
        if (
          method === "POST" &&
          path === "/servers" &&
          response.status >= 400 &&
          response.status !== 408 &&
          response.status < 500
        )
          throw new PurchaseRefused();
        if (response.status === 404 && method === "GET" && path.startsWith("/zones/"))
          return { rrset: null };
        if (!response.ok) throw Error("Hosting request failed");
        return response.json();
      });
  }
  async wait(resource, action) {
    for (let i = 0; i < 30; i++) {
      if (action.status === "success") return;
      if (action.status !== "running" || !Number.isSafeInteger(action.id)) throw Error();
      await sleep(500);
      ({ action } = await this.call("/" + resource + "/actions/" + action.id));
    }
    throw Error("Provider action timed out");
  }
  async dns({ generation, zone, ip }, create) {
    const base = "/zones/" + zone + "/rrsets";
    const path = base + "/" + generation + "/A";
    const { rrset } = await this.call(path);
    if (rrset) {
      if (rrset.records.length !== 1 || rrset.records[0].value !== ip)
        throw Error("Unexpected DNS target");
      if (create) return;
    } else if (!create) return;
    const { action } = create
      ? await this.call(base, { name: generation, type: "A", ttl: 60, records: [{ value: ip }] })
      : await this.call(path, undefined, "DELETE");
    await this.wait("zones", action);
  }
  async https({ vm }, open) {
    const name = "1ma-setup";
    const rules = [{ direction: "in", protocol: "tcp", port: "443", source_ips: ["0.0.0.0/0"] }];
    const { firewalls } = await this.call("/firewalls?name=" + name);
    if (!firewalls.length && !open) return;
    let [fw] = firewalls;
    if (!fw) {
      const created = await this.call("/firewalls", { name, rules });
      for (const action of created.actions) await this.wait("firewalls", action);
      fw = created.firewall;
    }
    if (!Number.isSafeInteger(fw.id)) throw Error();
    const [rule] = fw.rules;
    if (
      open &&
      (fw.rules.length !== 1 ||
        rule.direction !== "in" ||
        rule.protocol !== "tcp" ||
        rule.port !== "443" ||
        rule.source_ips.length !== 1 ||
        rule.source_ips[0] !== "0.0.0.0/0")
    )
      throw Error("Unexpected setup firewall");
    if (fw.applied_to.some((r) => r.type === "server" && r.server.id === vm) === open) return;
    const target = [{ type: "server", server: { id: vm } }];
    const { actions } = await this.call(
      "/firewalls/" + fw.id + "/actions/" + (open ? "apply_to_resources" : "remove_from_resources"),
      open ? { apply_to: target } : { remove_from: target },
    );
    for (const action of actions) await this.wait("firewalls", action);
  }
  async price() {
    const { pricing } = await this.call("/pricing");
    if (pricing.currency !== "EUR") throw Error();
    const server = pricing.server_types.find((s) => s.name === type);
    const ipv4 = pricing.primary_ips.find((s) => s.type === "ipv4");
    const total = (location) => cents(server, location) + cents(ipv4, location);
    const quote = total(primary);
    if (total(fallback) !== quote) throw Error("German prices differ");
    return quote;
  }
  async find({ generation }) {
    const { servers } = await this.call("/servers?label_selector=generation%3D" + generation);
    if (servers.length === 0) return null;
    if (servers.length !== 1 || servers[0].labels.generation !== generation) throw Error();
    return identity(servers[0]);
  }
  async inventory() {
    const { servers, meta } = await this.call("/servers?per_page=50");
    if (meta?.pagination?.next_page) throw Error("Inventory incomplete");
    return new Set(servers.map((s) => s.id));
  }
  async power({ vm }, on) {
    await this.call("/servers/" + vm + "/actions/" + (on ? "poweron" : "poweroff"), {});
  }
  async exists({ vm }) {
    return !!(await this.call("/servers/" + vm)).server;
  }
  async remove({ vm }) {
    await this.call("/servers/" + vm, undefined, "DELETE");
  }
  async prepare(order) {
    const { address, key } = this.config;
    const data = cloudInit(this.config, order);
    const name = "1ma-controller";
    const { ssh_keys } = await this.call("/ssh_keys?name=" + name);
    const ssh = ssh_keys[0] ?? (await this.call("/ssh_keys", { name, public_key: key })).ssh_key;
    if (ssh_keys.length && ssh.public_key.trim().split(/\s+/).slice(0, 2).join(" ") !== key)
      throw Error();
    const rules = [{ direction: "in", protocol: "tcp", port: "22", source_ips: [address + "/32"] }];
    const { firewalls } = await this.call("/firewalls?name=" + name);
    const firewall = firewalls[0] ?? (await this.call("/firewalls", { name, rules })).firewall;
    if (firewalls.length) {
      const [rule] = firewall.rules;
      if (
        firewall.rules.length !== 1 ||
        rule.direction !== "in" ||
        rule.protocol !== "tcp" ||
        rule.port !== "22" ||
        rule.source_ips.length !== 1 ||
        rule.source_ips[0] !== address + "/32"
      )
        throw Error();
    }
    return {
      name: "company-" + order.generation,
      server_type: type,
      location: primary,
      image: "ubuntu-24.04",
      labels: { generation: order.generation },
      firewalls: [{ firewall: firewall.id }],
      ssh_keys: [ssh.id],
      public_net: { enable_ipv4: true, enable_ipv6: false },
      user_data: data,
    };
  }
  async create(order, request) {
    if (request.labels.generation !== order.generation) throw Error();
    if (this.config.operatorKey) {
      try {
        const key = this.config.operatorKey(order);
        request.user_data = cloudInit({ ...this.config, key }, order);
      } catch {
        throw new PurchaseRefused();
      }
    }
    try {
      return identity((await this.call("/servers", request)).server);
    } catch (error) {
      if (!(error instanceof PurchaseRefused) || request.location !== primary) throw error;
      return identity((await this.call("/servers", { ...request, location: fallback })).server);
    }
  }
}
