Brings webhooks from the internet to this 1ma server through a small public gateway server.

## What it does

- Runs two programs and keeps them running: frpc, which holds a tunnel to
  the gateway server, and Caddy, which answers HTTPS for the hook address
  with its own Let's Encrypt certificate. Both are pinned releases,
  downloaded once and checked by hash.
- Passes on only `GET` and `POST` to `https://<domain>/h/<routine>/<token>`,
  up to 64 KB, to the 1ma Bots event intake on this server, with the routine
  and token as headers. Every other address gets 404. Logs keep no address or
  header, so a token is never written down.
- Passes on `GET https://<domain>/s/<app>` with its query (`code`, `state`)
  to 1ma Bots: the page Slack opens after the owner allows a bot's app. The
  address holds no secret; the query is not logged either.
- The gateway server only forwards encrypted connections: it never sees a
  hook's content or token.
- After a crash of the 1ma server it stops the copies left behind before
  starting new ones.
- `1ma gateway status` shows whether both programs run.

## Setup

The gateway is set up once by `vps/connect.mjs`: see the README.
