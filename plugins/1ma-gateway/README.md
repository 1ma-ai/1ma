# 1ma Gateway

Public HTTPS address for webhooks (`https://hooks.1ma.ai/h/<routine>/<token>`)
that reaches a 1ma server with no public address of its own.

```
sender ──HTTPS──▶ VPS :443 frps (SNI passthrough)
                    │  TLS tunnel, token, private CA, :7000
                    ▼
       1ma server: frpc ─▶ Caddy 127.0.0.1:38943 (Let's Encrypt, TLS-ALPN)
                             └─▶ 1ma Bots /api/v1/plugins/1ma-bots/http/hooks
                                 X-1ma-Routine, X-1ma-Token from the path
                             └─▶ 1ma Bots /api/v1/plugins/1ma-bots/http/slack
                                 GET /s/<app>?code&state (Slack's Allow page),
                                 X-1ma-Slack from the path, query kept
```

- **Plugin** (this folder): supervises frpc and Caddy as background
  services, restarts them with backoff, reconciles leftovers through a pid
  file (killed only when `/proc/<pid>/exe` is the pinned binary). Runs on
  Linux x64. Without `gateway.json` it stays idle and says so in
  `1ma gateway status`.
- **VPS** (`vps/setup.sh`, `vps/frps-policy.py`): Ubuntu 24.04 with frps
  0.72.0, key-only SSH, ufw open on 22, 443 and 7000 only. A frps server
  plugin accepts only an HTTPS proxy for exactly the configured domain, so a
  client with the token still cannot open TCP or UDP listeners.
- **DNS**: the hook domain is delegated to deSEC, which supports CAA. The
  certificate may be issued only to Caddy's own ACME account and only over
  TLS-ALPN (`accounturi`, `validationmethods`); no wildcard.

## Connect a server

On the 1ma server, with a dotenv file (mode 0600) holding
`GATEWAY_VPS_ROOT_PASSWORD` (first login only) and `DESEC_TOKEN`:

1. `node vps/connect.mjs vps --vps <IPv4>`: creates the tunnel token, a
   private CA with the frps certificate and an SSH key in
   `~/.config/1ma-gateway/`, sets up the VPS over SSH (host key trusted on
   first use, then pinned), and writes `gateway.json` (0600) into the
   plugin's folder.
2. `1ma plugin reload 1ma-gateway`. Caddy registers its ACME account; its
   first certificate order fails because the name has no address yet.
3. `node vps/connect.mjs dns --vps <IPv4>`: publishes CAA bound to that
   account, waits until both deSEC name servers answer it, then publishes
   the A record. It refuses while Caddy has no account.
4. `1ma plugin reload 1ma-gateway` (or wait for Caddy's retry), then
   `1ma gateway status`.

Both steps can be run again. Secrets are read from files only and never
printed.

## Limits

- One domain per gateway; one 1ma server per domain.
- Bodies over 64 KB get 413.
- `GET` on a hook address reaches the intake, which answers 405 until a
  provider preset needs verification by `GET`.
