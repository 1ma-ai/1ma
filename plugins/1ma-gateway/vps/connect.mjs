#!/usr/bin/env node
// Connects this 1ma server to its gateway VPS, step by step and safe to rerun:
//   node connect.mjs vps  — credentials, VPS setup over SSH, gateway.json for the plugin
//   node connect.mjs dns  — CAA bound to Caddy's ACME account, read back, then A to the VPS
// Secrets come from a 0600 dotenv file and stay in --state; nothing is printed.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    vps: { type: "string" },
    domain: { type: "string", default: "hooks.1ma.ai" },
    secrets: { type: "string", default: join(homedir(), ".config/1ma-gateway/secrets.env") },
    state: { type: "string", default: join(homedir(), ".config/1ma-gateway") },
    files: { type: "string", default: join(homedir(), ".1ma/plugins/1ma-gateway/files") },
    ssh: { type: "string", default: "ssh" },
    "ssh-keygen": { type: "string", default: "ssh-keygen" },
  },
});
const step = positionals[0];
const { domain, state, files } = values;
const SERVER_NAME = "frps.1ma-gateway";
const ACME_DIR = "acme-v02.api.letsencrypt.org-directory";
const DESEC = "https://desec.io/api/v1";
const DESEC_NS = ["ns1.desec.io", "ns2.desec.org"];

const fail = (message) => {
  console.error(message);
  process.exit(1);
};
if (step !== "vps" && step !== "dns") fail("usage: connect.mjs vps|dns --vps <address>");
if (!values.vps || !/^[0-9.]+$/.test(values.vps)) fail("--vps <IPv4 address> is required");

const secrets = Object.fromEntries(
  readFileSync(values.secrets, "utf8")
    .split("\n")
    .filter((line) => /^[A-Z_]+=/.test(line))
    .map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1).replace(/^(['"])(.*)\1$/, "$2")];
    }),
);
const secret = (name) => secrets[name] ?? fail(`${name} is missing in ${values.secrets}`);

mkdirSync(state, { recursive: true, mode: 0o700 });
const at = (name) => join(state, name);
const quiet = { stdio: ["ignore", "ignore", "inherit"] };

function credentials() {
  if (!existsSync(at("token")))
    writeFileSync(at("token"), randomBytes(32).toString("base64url"), { mode: 0o600 });
  if (!existsSync(at("ca.crt"))) {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ed25519",
        "-nodes",
        "-days",
        "3650",
        "-subj",
        "/CN=1ma gateway CA",
        "-keyout",
        at("ca.key"),
        "-out",
        at("ca.crt"),
      ],
      quiet,
    );
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "ed25519",
        "-nodes",
        "-subj",
        `/CN=${SERVER_NAME}`,
        "-keyout",
        at("frps.key"),
        "-out",
        at("frps.csr"),
      ],
      quiet,
    );
    writeFileSync(at("frps.ext"), `subjectAltName=DNS:${SERVER_NAME}\n`);
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        at("frps.csr"),
        "-CA",
        at("ca.crt"),
        "-CAkey",
        at("ca.key"),
        "-CAcreateserial",
        "-days",
        "3650",
        "-extfile",
        at("frps.ext"),
        "-out",
        at("frps.crt"),
      ],
      quiet,
    );
  }
  if (!existsSync(at("id_ed25519")))
    execFileSync(
      values["ssh-keygen"],
      ["-q", "-t", "ed25519", "-N", "", "-C", "1ma-gateway", "-f", at("id_ed25519")],
      quiet,
    );
}

// Host key trusted on first use, pinned in --state from then on.
const sshArgs = (password) => [
  "-o",
  `UserKnownHostsFile=${at("known_hosts")}`,
  "-o",
  "StrictHostKeyChecking=accept-new",
  "-o",
  "ConnectTimeout=15",
  ...(password
    ? [
        "-o",
        "PreferredAuthentications=password,keyboard-interactive",
        "-o",
        "PubkeyAuthentication=no",
      ]
    : ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-i", at("id_ed25519")]),
  `root@${values.vps}`,
];

function ssh(command, { password = false, input } = {}) {
  const env = { ...process.env };
  if (password) {
    const askpass = at("askpass.sh");
    writeFileSync(askpass, '#!/bin/sh\nprintf "%s\\n" "$GATEWAY_VPS_ROOT_PASSWORD"\n', {
      mode: 0o700,
    });
    Object.assign(env, {
      SSH_ASKPASS: askpass,
      SSH_ASKPASS_REQUIRE: "force",
      DISPLAY: ":0",
      GATEWAY_VPS_ROOT_PASSWORD: secret("GATEWAY_VPS_ROOT_PASSWORD"),
    });
  }
  return spawnSync(values.ssh, [...sshArgs(password), command], {
    env,
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "inherit", "inherit"],
  }).status;
}

function vps() {
  credentials();
  const inputs = join(state, "vps-inputs");
  mkdirSync(inputs, { recursive: true, mode: 0o700 });
  writeFileSync(join(inputs, "token"), readFileSync(at("token")), { mode: 0o600 });
  writeFileSync(join(inputs, "domain"), domain);
  writeFileSync(join(inputs, "frps.crt"), readFileSync(at("frps.crt")));
  writeFileSync(join(inputs, "frps.key"), readFileSync(at("frps.key")), { mode: 0o600 });
  for (const name of ["setup.sh", "frps-policy.py"])
    writeFileSync(join(inputs, name), readFileSync(join(here, name)), { mode: 0o700 });
  const archive = execFileSync("tar", ["-cf", "-", "-C", inputs, "."]);
  const remote =
    'set -e; d=$(mktemp -d); trap \'rm -rf "$d"\' EXIT; tar -xf - -C "$d"; bash "$d/setup.sh" "$d"';
  // Our key goes in over the password once; the setup, which turns password
  // login off, runs only over the key, so it cannot lock us out.
  if (ssh("true") !== 0) {
    const install =
      'install -d -m 700 /root/.ssh && k=$(cat) && { grep -qxF "$k" /root/.ssh/authorized_keys 2>/dev/null || printf \'%s\\n\' "$k" >> /root/.ssh/authorized_keys; } && chmod 600 /root/.ssh/authorized_keys';
    const status = ssh(install, {
      password: true,
      input: readFileSync(at("id_ed25519.pub"), "utf8").trim(),
    });
    if (status !== 0) fail(`adding the key over the password failed (exit ${status})`);
    if (ssh("true") !== 0) fail("key login does not work after adding the key");
  }
  const status = ssh(remote, { input: archive });
  if (status !== 0) fail(`VPS setup failed (exit ${status})`);
  if (ssh("true") !== 0) fail("key login does not work after setup");

  mkdirSync(files, { recursive: true, mode: 0o700 });
  const config = {
    domain,
    server: { address: values.vps, port: 7000, name: SERVER_NAME },
    token: readFileSync(at("token"), "utf8").trim(),
    caPem: readFileSync(at("ca.crt"), "utf8"),
  };
  writeFileSync(join(files, "gateway.json"), `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  console.log("VPS ready; gateway.json written. Reload the plugin, then run: connect.mjs dns");
}

async function desec(method, path, body) {
  const response = await fetch(`${DESEC}${path}`, {
    method,
    headers: {
      Authorization: `Token ${secret("DESEC_TOKEN")}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok)
    fail(`deSEC ${method} ${path}: ${response.status} ${(await response.text()).slice(0, 300)}`);
  return response.status === 204 ? null : response.json();
}

function accountUrl() {
  const users = join(files, "caddy", "data", "acme", ACME_DIR, "users");
  if (!existsSync(users)) return null;
  for (const user of readdirSync(users)) {
    for (const file of readdirSync(join(users, user)).filter((name) => name.endsWith(".json"))) {
      const location = JSON.parse(readFileSync(join(users, user, file), "utf8")).location;
      if (
        typeof location === "string" &&
        location.startsWith("https://acme-v02.api.letsencrypt.org/acme/acct/")
      )
        return location;
    }
  }
  return null;
}

async function readBack(caa) {
  for (const server of DESEC_NS) {
    const resolver = new Resolver();
    resolver.setServers(await new Resolver().resolve4(server));
    let found = [];
    try {
      found = await resolver.resolveCaa(domain);
    } catch {}
    const issue = found.filter((r) => r.issue !== undefined).map((r) => r.issue);
    const wild = found.filter((r) => r.issuewild !== undefined).map((r) => r.issuewild);
    if (issue.length !== 1 || issue[0] !== caa || wild.length !== 1 || wild[0] !== ";")
      return false;
  }
  return true;
}

async function dns() {
  const zone = encodeURIComponent(domain);
  const rrsets = await desec("GET", `/domains/${zone}/rrsets/`);
  const a = rrsets.find((r) => r.subname === "" && r.type === "A");
  const url = accountUrl();
  if (url === null) {
    if (a !== undefined)
      fail(`${domain} has an A record but Caddy has no ACME account: remove the A record first`);
    fail(
      "Caddy has not registered its ACME account yet: reload the plugin, wait a minute, run again",
    );
  }
  const caa = `letsencrypt.org; accounturi=${url}; validationmethods=tls-alpn-01`;
  await desec("PUT", `/domains/${zone}/rrsets/`, [
    { subname: "", type: "CAA", ttl: 3600, records: [`0 issue "${caa}"`, `0 issuewild ";"`] },
  ]);
  for (let attempt = 0; !(await readBack(caa)); attempt++) {
    if (attempt === 30)
      fail("deSEC name servers do not answer the CAA records yet; run again later");
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  await desec("PUT", `/domains/${zone}/rrsets/`, [
    { subname: "", type: "A", ttl: 3600, records: [values.vps] },
  ]);
  console.log("CAA bound to the ACME account and read back; A published. Reload the plugin.");
}

if (step === "vps") vps();
else await dns();
