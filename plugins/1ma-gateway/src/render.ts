import type { GatewayConfig } from "./config.js";

// Caddy's only listener, on the loopback address; frpc forwards the tunnel here.
export const LOCAL_PORT = 38943;
// Equal to the bots intake's own cap.
export const BODY_MAX = 64 * 1024;
export const ROUTE = "/api/v1/plugins/1ma-bots/http/hooks";
// The public address /h/<routine>/<token>; RE2 in Caddy, the same in JavaScript.
export const HOOK_PATH = "^/h/(rtn_[0-9a-f]{16})/([A-Za-z0-9_-]{16,128})$";
// The page Slack opens after Allow: /s/<app>?code=…&state=…. The path holds
// no secret (the one-time state is the secret), so the query goes on.
export const SLACK_ROUTE = "/api/v1/plugins/1ma-bots/http/slack";
export const SLACK_PATH = "^/s/(slk_[0-9a-f]{16})$";
// A redirect carries no body: one that says it has one is not passed on.
// Go keeps no Transfer-Encoding among the headers Caddy matches, so a chunked
// body is cut to this instead.
export const SLACK_BODY_MAX = 1024;

export function frpcToml(config: GatewayConfig, caFile: string): string {
  return `serverAddr = "${config.server.address}"
serverPort = ${config.server.port}
loginFailExit = false
auth.method = "token"
auth.token = "${config.token}"
transport.tls.enable = true
transport.tls.trustedCaFile = "${caFile}"
transport.tls.serverName = "${config.server.name}"
log.to = "console"
log.level = "warn"
log.disablePrintColor = true

[[proxies]]
name = "hooks"
type = "https"
customDomains = ["${config.domain}"]
localIP = "127.0.0.1"
localPort = ${LOCAL_PORT}
`;
}

// Only GET and POST /h/<routine>/<token> pass, as the headers the 1ma-bots
// intake reads; the token never reaches a URL upstream. Logs keep no request
// URI or header, so a token in the address is never written down.
export function caddyfile(
  config: GatewayConfig,
  storage: string,
  upstreamPort: number,
  acmeRootFile?: string,
): string {
  const upstream = `127.0.0.1:${upstreamPort}`;
  const acme =
    config.acme === undefined || acmeRootFile === undefined
      ? ""
      : `\t\t\tdir ${config.acme.directory}\n\t\t\ttrusted_roots ${acmeRootFile}\n`;
  return `{
	admin off
	persist_config off
	storage file_system ${storage}
	default_bind 127.0.0.1
	http_port ${LOCAL_PORT + 1}
	https_port ${LOCAL_PORT}
	auto_https disable_redirects
	log default {
		output stderr
		level WARN
		format filter {
			wrap json
			fields {
				request>uri delete
				request>headers delete
			}
		}
	}
}

https://${config.domain} {
	tls {
		issuer acme {
${acme}			disable_http_challenge
			alt_tlsalpn_port ${LOCAL_PORT}
		}
	}
	@hook {
		method GET POST
		path_regexp hook ${HOOK_PATH}
	}
	handle @hook {
		request_body {
			max_size ${BODY_MAX}
		}
		rewrite * ${ROUTE}?
		reverse_proxy ${upstream} {
			header_up Host ${upstream}
			header_up X-1ma-Routine {re.hook.1}
			header_up X-1ma-Token {re.hook.2}
			request_buffers ${BODY_MAX + 1}
			lb_try_duration 10s
			lb_try_interval 500ms
			lb_retry_match {
				expression \`{rp.status_code} == 503\`
			}
		}
	}
	@slack {
		method GET
		path_regexp slack ${SLACK_PATH}
		not header Content-Length *
	}
	handle @slack {
		request_body {
			max_size ${SLACK_BODY_MAX}
		}
		rewrite * ${SLACK_ROUTE}?{query}
		reverse_proxy ${upstream} {
			header_up Host ${upstream}
			header_up X-1ma-Slack {re.slack.1}
		}
	}
	handle {
		respond 404
	}
}
`;
}
