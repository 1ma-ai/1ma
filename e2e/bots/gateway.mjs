// The webhook gateway as it runs for real, on one runner: frps with the VPS's
// registration policy (plugins/1ma-gateway/vps), the 1ma-gateway plugin's own
// frpc and Caddy on the bots server, and Pebble as the certificate authority,
// which checks the name through the tunnel the way Let's Encrypt does.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { connect as tcp } from "node:net";
import path from "node:path";
import { requireEnv, waitFor } from "../lib/servers.mjs";

export const GATEWAY = "1ma-gateway";
export const DOMAIN = "hooks.gateway.test";
export const PUBLIC_PORT = 8443;
const FRPS_PORT = 7000;
const POLICY_PORT = 7400;
const PEBBLE_PORT = 14000;
const PEBBLE_MANAGEMENT_PORT = 15000;
const FRPS_NAME = "frps.gateway.test";

const repo = path.resolve(import.meta.dirname, "../..");
export const pluginDir = path.join(repo, "plugins", GATEWAY);
const tools = requireEnv("E2E_GATEWAY_TOOLS");
const root = path.join(requireEnv("E2E_ROOT"), "gateway");
const children = [];

export const logFiles = () =>
  readdirSync(root)
    .filter((name) => name.endsWith(".log"))
    .map((name) => path.join(root, name));

function start(name, command, args, env = {}) {
  const log = createWriteStream(path.join(root, `${name}.log`), { flags: "a" });
  const child = spawn(command, args, {
    cwd: root,
    env: { PATH: process.env.PATH, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  children.push(child);
  child.ended = new Promise((_, reject) => {
    child.once("error", (error) => reject(new Error(`${name} did not start: ${error.message}`)));
    child.once("exit", (code, sig) => reject(new Error(`${name} exited (${code ?? sig})`)));
  });
  child.ended.catch(() => {});
  return child;
}

const openssl = (...args) => execFileSync("openssl", args, { cwd: root, stdio: "ignore" });

// A CA and one certificate it signs for `names`, as PEM files in `root`.
function authority(prefix, names) {
  openssl(
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-days",
    "2",
    "-subj",
    `/CN=${prefix} test CA`,
    "-keyout",
    `${prefix}-ca.key`,
    "-out",
    `${prefix}-ca.pem`,
  );
  openssl(
    "req",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-subj",
    `/CN=${names[0]}`,
    "-keyout",
    `${prefix}.key`,
    "-out",
    `${prefix}.csr`,
  );
  writeFileSync(path.join(root, `${prefix}.ext`), `subjectAltName=${names.join(",")}\n`);
  openssl(
    "x509",
    "-req",
    "-in",
    `${prefix}.csr`,
    "-CA",
    `${prefix}-ca.pem`,
    "-CAkey",
    `${prefix}-ca.key`,
    "-CAcreateserial",
    "-days",
    "2",
    "-extfile",
    `${prefix}.ext`,
    "-out",
    `${prefix}.pem`,
  );
  return readFileSync(path.join(root, `${prefix}-ca.pem`), "utf8");
}

export const portOpen = (port) =>
  new Promise((resolve) => {
    const socket = tcp({ port, host: "127.0.0.1" }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", () => resolve(false));
  });

const listening = (port) => waitFor(`port ${port}`, 30_000, () => portOpen(port), 1_000);

/** frps and Pebble up; the configuration the connect script would write for the plugin. */
export async function startServers() {
  mkdirSync(root, { recursive: true });
  const frpCa = authority("frps", [`DNS:${FRPS_NAME}`]);
  const pebbleCa = authority("pebble", ["DNS:localhost", "IP:127.0.0.1"]);
  const token = randomBytes(32).toString("base64url");

  const policy = start("policy", "python3", [
    path.join(pluginDir, "vps/frps-policy.py"),
    String(POLICY_PORT),
    DOMAIN,
  ]);
  // As vps/setup.sh writes it, on ports a runner may open.
  writeFileSync(
    path.join(root, "frps.toml"),
    `bindPort = ${FRPS_PORT}
vhostHTTPSPort = ${PUBLIC_PORT}
auth.method = "token"
auth.token = "${token}"
transport.tls.force = true
transport.tls.certFile = "${path.join(root, "frps.pem")}"
transport.tls.keyFile = "${path.join(root, "frps.key")}"
log.to = "console"
log.level = "info"
log.disablePrintColor = true

[[httpPlugins]]
name = "policy"
addr = "127.0.0.1:${POLICY_PORT}"
path = "/"
ops = ["NewProxy"]
`,
  );
  const frps = start("frps", path.join(tools, "frps"), ["-c", path.join(root, "frps.toml")]);
  writeFileSync(
    path.join(root, "pebble.json"),
    JSON.stringify({
      pebble: {
        listenAddress: `127.0.0.1:${PEBBLE_PORT}`,
        managementListenAddress: `127.0.0.1:${PEBBLE_MANAGEMENT_PORT}`,
        certificate: path.join(root, "pebble.pem"),
        privateKey: path.join(root, "pebble.key"),
        httpPort: 5002,
        tlsPort: PUBLIC_PORT,
        ocspResponderURL: "",
        externalAccountBindingRequired: false,
      },
    }),
  );
  const pebble = start(
    "pebble",
    path.join(tools, "pebble"),
    ["-config", path.join(root, "pebble.json")],
    {
      PEBBLE_VA_NOSLEEP: "1",
      PEBBLE_WFE_NONCEREJECT: "0",
    },
  );
  await Promise.race([
    Promise.all([POLICY_PORT, FRPS_PORT, PEBBLE_PORT, PEBBLE_MANAGEMENT_PORT].map(listening)),
    ...[policy, frps, pebble].map((child) => child.ended),
  ]);
  return {
    domain: DOMAIN,
    server: { address: "127.0.0.1", port: FRPS_PORT, name: FRPS_NAME },
    token,
    caPem: frpCa,
    acme: { directory: `https://localhost:${PEBBLE_PORT}/dir`, rootPem: pebbleCa },
    pebbleCa,
  };
}

export function stopServers() {
  for (const child of children.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
}

// The root Pebble issues the gateway's certificate under; a sender trusts it.
export async function issuingRoot(pebbleCa) {
  return new Promise((resolve, reject) => {
    request(
      {
        host: "127.0.0.1",
        port: PEBBLE_MANAGEMENT_PORT,
        path: "/roots/0",
        servername: "localhost",
        ca: pebbleCa,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      },
    )
      .on("error", reject)
      .end();
  });
}

/** One request to the public name, through frps, the tunnel and Caddy. */
export function send(trust, pathname, { method = "POST", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: PUBLIC_PORT,
        servername: DOMAIN,
        ca: trust,
        method,
        path: pathname,
        agent: false,
        timeout: 30_000,
        headers: { host: DOMAIN, "content-type": "application/json", ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("timeout", () => req.destroy(new Error(`${method} ${pathname} timed out`)));
    req.on("error", reject);
    req.end(body);
  });
}

// Headers and a part of the promised body, then the connection is cut: the
// proxy logs an error about the request.
export function abortedSend(trust, pathname, headers) {
  return new Promise((resolve) => {
    const req = request({
      host: "127.0.0.1",
      port: PUBLIC_PORT,
      servername: DOMAIN,
      ca: trust,
      method: "POST",
      path: pathname,
      agent: false,
      headers: { host: DOMAIN, "content-length": "4096", ...headers },
    });
    req.on("error", () => resolve());
    req.on("close", () => resolve());
    req.write('{"partial":');
    setTimeout(() => req.destroy(), 1_500);
  });
}

/**
 * Runs the frp release's own client against frps with `proxies` (TOML) and the
 * gateway's token; returns what it printed within a few seconds.
 */
export async function foreignClient(config, proxies) {
  const file = path.join(root, `client-${randomBytes(4).toString("hex")}.toml`);
  writeFileSync(path.join(root, "frps-ca-copy.pem"), config.caPem);
  writeFileSync(
    file,
    `serverAddr = "127.0.0.1"
serverPort = ${FRPS_PORT}
loginFailExit = false
auth.method = "token"
auth.token = "${config.token}"
transport.tls.enable = true
transport.tls.trustedCaFile = "${path.join(root, "frps-ca-copy.pem")}"
transport.tls.serverName = "${FRPS_NAME}"
log.to = "console"
log.level = "info"
log.disablePrintColor = true

${proxies}`,
  );
  const child = spawn(path.join(tools, "frpc"), ["-c", file], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  await new Promise((resolve) => setTimeout(resolve, 6_000));
  child.kill("SIGKILL");
  return output;
}

// Where the plugin reads it, as `1ma gateway status` names the file.
export function writeConfig(file, config) {
  const { pebbleCa: _ca, ...gateway } = config;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(gateway, null, 2)}\n`, { mode: 0o600 });
}
