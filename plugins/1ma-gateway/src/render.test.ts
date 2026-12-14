import { expect, it } from "vitest";
import type { GatewayConfig } from "./config.js";
import {
  BODY_MAX,
  caddyfile,
  frpcToml,
  HOOK_PATH,
  LOCAL_PORT,
  ROUTE,
  SLACK_BODY_MAX,
  SLACK_PATH,
  SLACK_ROUTE,
} from "./render.js";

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

it("accepts only /s/<app> as a Slack Allow page address", () => {
  const slack = new RegExp(SLACK_PATH, "u");
  expect(slack.exec("/s/slk_0123456789abcdef")?.slice(1)).toEqual(["slk_0123456789abcdef"]);
  for (const path of [
    "/s/slk_0123456789abcdef/",
    "/s/slk_0123456789abcdef/x",
    "/s/slk_0123456789ABCDEF",
    "/s/slk_0123",
    "/s/rtn_0123456789abcdef",
    `/s/slk_0123456789abcdef%2F..`,
    "/x/s/slk_0123456789abcdef",
    SLACK_ROUTE,
  ])
    expect(slack.test(path), path).toBe(false);
});

it("routes a Slack Allow page, query and all, to the bots plugin with the app as a header", () => {
  const file = caddyfile(CONFIG, "/data", 38886);
  const block = file.slice(file.indexOf("@slack {"), file.indexOf("\thandle {\n\t\trespond 404"));
  expect(block).toContain(`path_regexp slack ${SLACK_PATH}`);
  expect(block).toContain("method GET\n");
  expect(block).toContain("not header Content-Length *\n");
  expect(block).not.toContain("POST");
  // Slack's code and state come in the query; it goes on as it came.
  expect(block).toContain(`rewrite * ${SLACK_ROUTE}?{query}\n`);
  expect(block).toContain("header_up X-1ma-Slack {re.slack.1}");
  expect(block).toContain(`max_size ${SLACK_BODY_MAX}\n`);
  expect(block).toContain("reverse_proxy 127.0.0.1:38886");
  // The hook route still drops the query.
  expect(file).toContain(`rewrite * ${ROUTE}?\n`);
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
