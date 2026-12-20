# Company model service

One company VM, one OpenAI-compatible HTTPS chat-completions endpoint, one permitted model. The worker sees only the alias `company`, a random VM credential, a loopback port and the token limits. An untrusted worker can spend up to the company limit. It cannot issue setup links or obtain the vendor credential. Root, the verified runtime, the configured model vendor and the authenticated Telegram client are trusted. Root access to the VM is equivalent to access to the key. Never expose a shell, a filesystem browser, process memory, raw backups or a generic command interface to an operator or agent.

## Provisioning contract

Use the verified, sealed company bundle on a fresh systemd VM after installing the worker. Install nftables. The bundle includes the same checksummed Caddy 2.11.9 executable as 1ma Gateway. Keep any distribution Caddy service disabled. Keep other listeners off the public interfaces. The controller creates a DNS A record with a fresh random 32-hex-character label under its setup zone, pointing to this VM. Pass the resulting single hostname as `host`. No DNS credential goes to the VM.

The VM firewall in `cloud/setup/company.nft` takes the controller's IPv4 address as `nft -D controller="$controller" -f cloud/setup/company.nft`. Install it persistently before startup. If provisioning supplies the surrounding default-deny chain, retain the exact `inet company setup_ports` timeout set and the two HTTPS rules before established connections in that chain. A separate upstream firewall must allow TCP 443 to reach this filter while a link is open. Do not expose HTTP, UDP 443 or any service port. Only the controller gets SSH.

Run `cloud/proxy/install` once as the provisioner from the release. Supply the following JSON structure on private stdin, substituting the controller's settings. Never use shell arguments, user data or a task for the bot token.

```json
{
  "host": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.setup.example",
  "company": "Lipa",
  "bot": "42:fixture",
  "policy": {
    "provider": "Example",
    "endpoint": "https://model.example/v1/chat/completions",
    "model": "fixture",
    "context": 32768,
    "input": 100,
    "output": 300,
    "limit": 1000000000
  }
}
```

The installer creates two non-login users, installs a dedicated Node runtime and issues the worker file with group `1ma-channel` and mode 0640. The policy and bot token live in `/etc/1ma-proxy.json` (root and proxy only). The key lives separately in `/var/lib/1ma-proxy/vendor` (proxy only). Exclude these files and temporary writes from diagnostics. Stop work during upgrades. Preserve the private state directory and VM credential across restarts.

## Spend and reporting

Use integer nanodollars for the monthly limit, rates per token and costs. Require a vendor-enforced hard **combined** context bound, one completion per request, reliable prompt and completion counts including billed reasoning, flat per-token prices and no additional fees. Configure the full bound and maximum applicable rates. Do not admit a vendor until these assumptions have been verified. This is a text and function-calling adapter. It sends a single non-streaming request and adapts the final answer to OpenCode's event stream. No arbitrary routes, vendor headers, redirects, provider overrides or paid vendor tools.

OpenCode declares text-only model input so inline images stay out of requests, including on later turns. The proxy also replaces image and PDF parts in compatible chat requests with text notes before dispatch. Unsupported or malformed content parts still fail validation.

OpenCode receives the combined context window for automatic compaction. Both the worker and the proxy cap a reply at half the window or 8192 tokens, whichever is smaller. Verify that the vendor accepts this cap and that the window fits the initial system prompt, the configured tool schemas and a reply. OpenCode counts them before the first turn. The policy's `output` field is a price per token. The upstream deadline is 280 seconds, below the 290-second proxy socket timeout and OpenCode 2.6.4’s 300-second default header timeout.

A single SQLite insert reserves the entire window at the higher rate before each attempt, including key checks. If even one full reservation does not fit, smaller calls are also refused before dispatch and no row is added. Periods follow UTC dispatch time. Require the vendor to leave refused calls unbilled.

The `usage` table in `/var/lib/1ma-proxy/usage.db` contains ISO UTC `time`, configured `model`, `purpose` (setup/chat), `input` and `output` token counts, `cost` and `outcome`. Sum all costs for the amount counted against the limit. Only `ok` rows have measured usage.

| Outcome       | Meaning                                                                           | Token counts  | Cost                  |
| ------------- | --------------------------------------------------------------------------------- | ------------- | --------------------- |
| `ok`          | Validated completion                                                              | Vendor counts | Calculated from usage |
| `key-refused` | Vendor returned 401 or 403                                                        | Null          | Zero                  |
| `refused`     | Vendor returned other non-2xx except 504 or 524                                   | Null          | Zero                  |
| `unknown`     | HTTP 504 or 524, local timeout, lost reply, invalid or oversized success response | Null          | Full reservation      |
| `reserved`    | In progress or interrupted before reconciliation                                  | Null          | Full reservation      |

## Enrollment

After contact enrollment WP9 calls `await issueKeyLink(telegramUserId, language)` from `cloud/setup/issue.mjs` as the trusted VM provisioner. Use the enrolled positive numeric user ID, never a group, username or a request parameter. Use `ru` or `en` from the conversation. The private socket accepts one active link. A retry while active fails. The only output is success or failure. The bot sends a private inline keyboard Mini App button after HTTPS readiness and a confirmation on save. A failed confirmation emits a fixed diagnostic and leaves the saved key in effect.

The gate socket activates a fixed root helper. It opens only TCP 443 for up to 30 minutes and stops Caddy on disconnect. The kernel timeout and service runtime limit bound a failed cleanup. There is no persistent public route. The setup path serves an inert shell until [Telegram init data](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app) verifies. The company and provider appear only then. A failed probe can be retried while the link is live. A successful save, expiry or proxy restart invalidates the link. Caddy uses [TLS-ALPN](https://caddyserver.com/docs/caddyfile/directives/tls), disables redirects and the admin endpoint and proxies only to the separate setup socket. No external scripts, access logs or browser storage.
