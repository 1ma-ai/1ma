import { isIPv4 } from "node:net";
import { cloudInit } from "./init.mjs";

const location = "nbg1";
const type = "cx33";
function cents(item) {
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
          response.status < 500
        )
          throw new PurchaseRefused();
        if (!response.ok) throw Error("Hosting request failed");
        return response.json();
      });
  }
  async price() {
    const { pricing } = await this.call("/pricing");
    if (pricing.currency !== "EUR") throw Error();
    return (
      cents(pricing.server_types.find((s) => s.name === type)) +
      cents(pricing.primary_ips.find((s) => s.type === "ipv4"))
    );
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
      location,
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
    const { server } = await this.call("/servers", request);
    return identity(server);
  }
}
