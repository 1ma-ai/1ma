import { expect, it } from "vitest";
import type { GatewayConfig } from "./config.js";
import { BODY_MAX, caddyfile, frpcToml, HOOK_PATH, LOCAL_PORT, ROUTE } from "./render.js";

const CONFIG: GatewayConfig = {
  domain: "hooks.example.com",
  server: { address: "203.0.113.7", port: 7000, name: "frps.test" },
  token: "t".repeat(43),
  caPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n",
};
const ROUTINE = "rtn_0123456789abcdef";
const TOKEN = "A".repeat(43);

it("accepts only /h/<routine>/<token> as a hook address", () => {
  const hook = new RegExp(HOOK_PATH, "u");
  expect(hook.exec(`/h/${ROUTINE}/${TOKEN}`)?.slice(1)).toEqual([ROUTINE, TOKEN]);
  for (const path of [
    `/h/${ROUTINE}/${TOKEN}/`,
    `/h/${ROUTINE}/${TOKEN}/x`,
    `/h/${ROUTINE}`,
    `/h/rtn_0123456789ABCDEF/${TOKEN}`,
    `/h/${ROUTINE}/short`,
    `/h/${ROUTINE}/${TOKEN}%2F..`,
    `/x/h/${ROUTINE}/${TOKEN}`,
    ROUTE,
    "/api/v1/plugins/1ma-bots/http/hooks/../../../threads",
  ])
    expect(hook.test(path), path).toBe(false);
});

it("routes a hook to the bots intake with the routine and token as headers, never in the URL", () => {
  const file = caddyfile(CONFIG, "/data", 38886);
  expect(file).toContain(`path_regexp hook ${HOOK_PATH}`);
  // The trailing "?" replaces the caller's query with none.
  expect(file).toContain(`rewrite * ${ROUTE}?\n`);
  expect(file).toContain("header_up X-1ma-Routine {re.hook.1}");
  expect(file).toContain("header_up X-1ma-Token {re.hook.2}");
  // A 503 is bb saying the plugin is not running yet: the buffered body is sent again.
  expect(file).toContain("lb_retry_match {\n\t\t\t\texpression `{rp.status_code} == 503`\n\t\t\t}");
  // Caddy replays a body only when it is shorter than the buffer, so a body of
  // exactly the cap needs one byte more.
  expect(file).toContain(`request_buffers ${BODY_MAX + 1}\n`);
  expect(file).toContain("header_up Host 127.0.0.1:38886");
  expect(file).toContain("reverse_proxy 127.0.0.1:38886");
  expect(file).toContain("max_size 65536\n");
  expect(file).toContain("method GET POST");
  expect(file).toMatch(/handle \{\n\t\trespond 404\n\t\}/u);
});

it("keeps Caddy on loopback, without an admin API, HTTP redirects or request details in logs", () => {
  const file = caddyfile(CONFIG, "/data", 38886);
  for (const line of [
    "admin off",
    "default_bind 127.0.0.1",
    `https_port ${LOCAL_PORT}`,
    "auto_https disable_redirects",
    "disable_http_challenge",
    `alt_tlsalpn_port ${LOCAL_PORT}`,
    "request>uri delete",
    "request>headers delete",
  ])
    expect(file).toContain(line);
  expect(file).toContain("https://hooks.example.com {");
});

it("opens one HTTPS tunnel for the domain over pinned TLS", () => {
  const toml = frpcToml(CONFIG, "/work/ca.pem");
  expect(toml).toContain('serverAddr = "203.0.113.7"');
  expect(toml).toContain('transport.tls.trustedCaFile = "/work/ca.pem"');
  expect(toml).toContain('transport.tls.serverName = "frps.test"');
  expect(toml).toContain(`localPort = ${LOCAL_PORT}`);
  expect(toml.match(/\[\[proxies\]\]/gu)).toHaveLength(1);
  expect(toml).toContain('type = "https"');
  expect(toml).toContain('customDomains = ["hooks.example.com"]');
});

it("uses another ACME directory only when the configuration names one", () => {
  expect(caddyfile(CONFIG, "/data", 38886, "/work/root.pem")).not.toContain("dir ");
  const file = caddyfile(
    { ...CONFIG, acme: { directory: "https://localhost:14000/dir", rootPem: CONFIG.caPem } },
    "/data",
    38886,
    "/work/root.pem",
  );
  expect(file).toContain("dir https://localhost:14000/dir\n");
  expect(file).toContain("trusted_roots /work/root.pem\n");
});
