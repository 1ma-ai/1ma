// The same HTTP contract feeds the adapter tests, controller and CI VM.
export class FakeHosting {
  accounts = new Map();
  nextAccount = 1;
  async storage(path, body, method = body ? "POST" : "GET") {
    if (this.storageFailure) throw Error(this.storageFailure);
    const base = "/storage_boxes/42";
    const action = { status: "success" };
    if (path === base)
      return { storage_box: { id: 42, username: "u123", server: "u123.your-storagebox.de" } };
    if (path === base + "/subaccounts" && method === "POST") {
      if (body.access_settings.readonly || !body.access_settings.ssh_enabled || !body.password)
        throw Error();
      const id = this.nextAccount++;
      const username = "u123-sub" + id;
      await this.addAccount?.(body);
      this.accounts.set(id, {
        id,
        name: body.name,
        home_directory: body.home_directory,
        username,
        server: username + ".your-storagebox.de",
      });
      return { subaccount: { id }, action };
    }
    if (path.startsWith(base + "/subaccounts?name=") && method === "GET") {
      return {
        subaccounts: [...this.accounts.values()].filter((a) => a.name === path.split("=")[1]),
      };
    }
    const id = Number(path.split("/").at(-1));
    if (path === base + "/subaccounts/" + id && method === "DELETE" && this.accounts.has(id)) {
      await this.removeAccount?.();
      this.accounts.delete(id);
      return { action };
    }
    throw Error("Unexpected storage request");
  }
  calls = [];
  dns = new Map();
  open = new Set();
  servers = [];
  cents = 899;
  visible = true;
  loseResponse = false;
  async call(path, body, method = body ? "POST" : "GET") {
    this.calls.push({ path, body, method });
    const zone = /^\/zones\/([\w.-]+)\/rrsets(?:\/([a-f0-9]{32})\/A)?$/.exec(path);
    const action = { status: "success" };
    if (zone) {
      const host = (zone[2] ?? body.name) + "." + zone[1];
      if (method === "GET")
        return { rrset: this.dns.has(host) ? { records: [{ value: this.dns.get(host) }] } : null };
      if (method === "DELETE") this.dns.delete(host);
      else if (body.type === "A") this.dns.set(host, body.records[0].value);
      else throw Error();
      return { action };
    }
    if (path === "/firewalls?name=1ma-setup") return { firewalls: this.setup ? [this.setup] : [] };
    if (path === "/firewalls" && body.name === "1ma-setup") {
      this.setup = { ...body, id: 3, applied_to: [] };
      return { firewall: this.setup, actions: [action] };
    }
    if (
      path === "/firewalls/3/actions/apply_to_resources" ||
      path === "/firewalls/3/actions/remove_from_resources"
    ) {
      if (body.apply_to) this.open.add(body.apply_to[0].server.id);
      else this.open.delete(body.remove_from[0].server.id);
      this.setup.applied_to = Array.from(this.open, (id) => ({ type: "server", server: { id } }));
      return { actions: [action] };
    }
    switch (path.split("?")[0]) {
      case "/pricing": {
        const price = (net) =>
          ["nbg1", "fsn1"].map((location) => ({ location, price_monthly: { net } }));
        return {
          pricing: {
            currency: "EUR",
            server_types: [{ name: "cx33", prices: price(((this.cents - 50) / 100).toFixed(4)) }],
            primary_ips: [{ type: "ipv4", prices: price("0.5000") }],
          },
        };
      }
      case "/ssh_keys":
        return body ? { ssh_key: { id: 1 } } : { ssh_keys: [] };
      case "/firewalls":
        return body ? { firewall: { id: 2 } } : { firewalls: [] };
      case "/servers": {
        if (method === "GET") {
          if (!this.visible) return { servers: [] };
          const selector = new URLSearchParams(path.split("?")[1]).get("label_selector");
          return {
            servers: this.servers.filter(
              (s) => !selector || selector === "generation=" + s.labels.generation,
            ),
          };
        }
        const server = {
          id: this.calls.length,
          labels: body.labels,
          status: "running",
          public_net: { ipv4: { ip: "127.0.0.1" } },
        };
        this.servers.push(server);
        if (this.loseResponse) throw Error("HOSTING_SENTINEL");
        return { server };
      }
      default: {
        const power = /^\/servers\/(\d+)\/actions\/power(on|off)$/.exec(path);
        if (power) {
          const server = this.servers.find((s) => s.id === Number(power[1]));
          server.status = power[2] === "on" ? "running" : "off";
          return { action: { status: "success" } };
        }
        const found = /^\/servers\/(\d+)$/.exec(path);
        if (!found) throw Error(path);
        const id = Number(found[1]);
        if (method === "DELETE" && this.refuseDeletion) throw Error("provider unavailable");
        if (method === "DELETE") this.servers = this.servers.filter((s) => s.id !== id);
        return { server: this.servers.find((s) => s.id === id) ?? null };
      }
    }
  }
}

export const config = {
  origin: "https://control.example.com",
  address: "127.0.0.1",
  key: "ssh-ed25519 " + "A".repeat(68),
  ghDigest: "a".repeat(64),
  hosting: "HOSTING_SENTINEL",
  dns: "DNS_SENTINEL",
  backup: "BACKUP_SENTINEL",
  ssh: "SSH_SENTINEL",
};
export const desired = {
  zone: "setup.example",
  policy: {
    provider: "Example",
    endpoint: "https://model.example/v1/chat/completions",
    model: "fixture",
    context: 8192,
    input: 100,
    output: 300,
    limit: 100000000,
  },
  workerDigest: "a".repeat(64),
  serviceDigest: "b".repeat(64),
  release: "b".repeat(40),
  settings: {},
  template: "v1",
};

export const botToken = (id = 12345678) => id + ":BOT_SENTINEL_abcdefghijklmnopqrstu";
export const getMe = async (url, init) => {
  const id = Number(/^https:\/\/api\.telegram\.org\/bot(\d+):[\w-]+\/getMe$/.exec(url)?.[1]);
  if (!id || init.redirect !== "error") throw Error();
  return Response.json(
    id === 99999 ? { ok: false } : { ok: true, result: { is_bot: true, id, username: "team_bot" } },
  );
};
export function seed(controller, count = 6) {
  for (let n = 0; n < count; n++) {
    const id = 12345678 + n;
    controller.db.prepare("insert into tokens(bot,token) values(?,?)").run(id, botToken(id));
  }
}
