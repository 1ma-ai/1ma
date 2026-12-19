// The same HTTP contract feeds the adapter tests, controller and CI VM.
export class FakeHosting {
  calls = [];
  servers = [];
  cents = 899;
  visible = true;
  loseResponse = false;
  async call(path, body, method = body ? "POST" : "GET") {
    this.calls.push({ path, body, method });
    switch (path.split("?")[0]) {
      case "/pricing": {
        const price = (net) => [{ location: "nbg1", price_monthly: { net } }];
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
  workerDigest: "a".repeat(64),
  serviceDigest: "b".repeat(64),
  release: "b".repeat(40),
  settings: {},
  template: "v1",
};
