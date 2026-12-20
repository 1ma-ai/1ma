import { createServer } from "node:http";
import { chmodSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Gateway, bounded } from "./gateway.mjs";
import { Links } from "../setup/links.mjs";
import { lease } from "../setup/lease.mjs";
import { page, form, invitation, confirmation } from "../setup/page.mjs";

function listener(handle) {
  const server = createServer(
    { requestTimeout: 15000, headersTimeout: 10000, connectionsCheckingInterval: 5000 },
    async (req, res) => {
      res.setHeader("cache-control", "no-store");
      res.setHeader("x-content-type-options", "nosniff");
      try {
        const { status, body, type, headers, after } = await handle(req);
        res.writeHead(status, { "content-type": type ?? "text/plain", ...headers });
        if (after) res.once("close", after);
        res.end(body);
      } catch {
        res.writeHead(400);
        res.end();
      }
    },
  );
  server.maxConnections = 32;
  server.setTimeout(290000);
  return server;
}

export function model(gateway) {
  return listener(async (req) => {
    if (req.method !== "POST") return { status: 405 };
    return gateway.chat(req.url, req.headers.authorization, await bounded(req, 2 * 1024 * 1024));
  });
}

export function setup(config, gateway, acquire = lease, send = fetch) {
  const { bot, host, company } = config;
  const links = new Links(bot);
  const denied = { status: 404 };
  async function notify(user, message) {
    const res = await send("https://api.telegram.org/bot" + bot + "/sendMessage", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: user, ...message }),
    });
    if (!res.ok || !(await bounded(res.body, 32768)).ok) throw Error("Telegram failed");
  }
  let close;
  const issue = listener(async (req) => {
    if (req.method !== "POST" || req.url !== "/issue") return denied;
    const { user, language } = await bounded(req, 1024);
    const path = links.issue(user, language);
    const link = links.link;
    try {
      close = await acquire(host, () => {
        if (links.link === link) links.link = undefined;
      });
      if (!links.active(path)) throw Error("Route closed");
      await notify(user, invitation(company, language, "https://" + host + path));
      return { status: 204 };
    } catch {
      if (links.link === link) {
        links.link = undefined;
        close?.();
      }
      return { status: 503 };
    }
  });
  const setupPage = listener(async (req) => {
    const path = req.url;
    if (req.headers.host !== host || !links.active(path)) return denied;
    const { user, language } = links.link;
    if (req.method === "GET") return page(language);
    if (
      req.method !== "POST" ||
      req.headers.origin !== "https://" + host ||
      req.headers["content-type"] !== "application/json"
    )
      return denied;
    const { data, key } = await bounded(req, 16384);
    if (!links.authorized(path, data)) return denied;
    if (key === undefined) return form(company, config.policy.provider, language);
    const release = close;
    const status = await links.submit(path, data, key, gateway);
    if (status === "denied") return denied;
    if (status === "saved") {
      void notify(user, confirmation(language)).catch(() =>
        console.error("Key confirmation unavailable"),
      );
      // The client may disconnect while the upstream is verifying the key.
      if (req.destroyed && req.socket.destroyed) release();
      else return { status: 200, body: status, after: release };
    }
    return { status: 200, body: status };
  });
  return { issue, setupPage };
}

if (import.meta.main) {
  process.on("uncaughtException", () => {
    console.error("Model service failure");
    process.exit(1);
  });
  process.umask(0o077);
  const config = JSON.parse(readFileSync("/etc/1ma-proxy.json", "utf8"));
  const state = "/var/lib/1ma-proxy/";
  const gateway = new Gateway(
    new DatabaseSync(state + "usage.db"),
    config.policy,
    config.worker.key,
    fetch,
    state + "vendor",
  );
  const { issue, setupPage } = setup(config, gateway);
  for (const [name, server, mode] of [
    ["setup", setupPage, 0o660],
    ["issue", issue, 0o600],
  ]) {
    const path = "/run/1ma-proxy/" + name + ".sock";
    rmSync(path, { force: true });
    server.listen(path, () => chmodSync(path, mode));
  }
  model(gateway).listen(config.worker.port, "127.0.0.1");
}
