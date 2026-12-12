# Coworker routines, part 4a: the GitHub preset

12.12.2026. Step 4 of `2026-12-10-coworker-events.md` ("Presets, one small PR each"), GitHub first.
Parts 2a, 2b and 3 (events core, the page, the `hooks.1ma.ai` gateway) are shipped; a live event from
outside reached a coworker on 12.12.

## Owner's decisions (12.12.2026)

- Who sets the webhook up in GitHub: «1ma сама» — 1ma creates the repository webhook with its own
  secret through the GitHub login already connected on the server, and removes it with the routine.
  The address and the secret never pass through a chat.
- The page, as mocked up: the Signature row shows `GitHub: <owner/repo> · <events>` with no button;
  **New address** puts the new address into GitHub itself. «Но не усложняйте и не пиши лишний текст
  там, где можно не писать. Строгий емкий стиль, но при этом доступно понятный.»
- Standing: research first, ready-made parts, plan reviewed by GPT Astra before code, interface in
  English, design only from existing components.

## Research (12.12, `research-github-preset.md` in the bots thread's storage)

- GitHub signs with `X-Hub-Signature-256: sha256=<hex>`, HMAC-SHA256 of the raw body with the hook's
  secret; compared in constant time. It answers within 10 s, **never retries by itself**, and keeps
  deliveries for 3 days with a redeliver endpoint; a redelivery keeps its `X-GitHub-Delivery`. Order
  is not guaranteed. A new hook sends `ping`, whose `hook.config.url` holds the full address.
- n8n and Pipedream create the repository hook through the REST API as the user
  (`POST /repos/{owner}/{repo}/hooks`, `name: web`, `content_type: json`), keep its id and delete it
  when the workflow goes; n8n makes a 32-byte secret itself and verifies the raw body; it ignores
  `ping`. Make has the user paste a token. A hook needs repository admin; classic scope `repo` (or
  `write:repo_hook`) suffices; at most 20 hooks per event per repository.
- Example payloads are 9–28 KB (`issues.opened` 13.5 KB, `pull_request.opened` 28 KB); a long pull
  request body or a big `push` can pass the 64 KB cap.
- What bb offers: the built-in `github` plugin works through the server's `gh` login (here the
  account `1ma-ai`, scopes `gist read:org repo workflow`); it spawns `gh`, and tells the user to run
  `gh auth login` when it is missing. We use the same login the same way. A login of its own per
  user (OAuth, for clients) belongs to the Connections step, not here.

## Design

### Signature scheme `github`

- `EventSignature` gains `{ scheme: "github"; keyId; repo; events; hookId: number | null }`.
- The secret is 32 random bytes, hex (as n8n), made by 1ma, kept in the routine's key file like the
  Standard Webhooks key (`keys.ts`), never returned by any tool or RPC.
- Verification on the untouched bytes: `X-Hub-Signature-256` must be `sha256=` and 64 hex digits;
  HMAC-SHA256 with the secret; `timingSafeEqual`. Missing or wrong: the same bare `404` as now.
- Dedupe keys on `X-GitHub-Delivery` (already in `DELIVERY_HEADERS`), so a redelivery of an event
  already taken is `duplicate`, and a redelivery of one that never arrived is taken.
- `ping` (header `X-GitHub-Event: ping`, after a good signature): in setup it is stored as a sample,
  so the coworker sees at once that GitHub reaches the routine; outside setup it is answered
  `202 {"status":"filtered"}`, counted as filtered, and never starts a run, whatever the conditions.
- The address is still scrubbed from bodies and headers (ping carries it).
- `tidy` keeps the key files of `github` routines too (`signingKeyFiles` today selects only
  `standard-webhooks`).

### Connecting a repository (tool `routine_github_connect`)

`routine_github_connect({ routine, repo: "owner/name", events: ["issues", ...] })`, only in a turn the
owner wrote themselves (as `routine_event_address`: it makes a new address and writes to GitHub).
Events are GitHub event names (`^[a-z_]+$`, 1–20 of them) or `["*"]`.

1. The routine must run on events. `GET /repos/{repo}` must show `permissions.admin: true`;
   otherwise the tool says the connected GitHub account cannot add webhooks to that repository.
   No `gh` or no login: the tool says so in one line, as bb's own GitHub plugin does.
2. Make a new token and a new secret; in one transaction store the token hash, the new signature
   (`hookId: null`), `addressIssuedAt`, and reopen the setup window (as a new address does). The old
   address stops at once. Committing before GitHub is called lets the `ping` that follows the
   hook's creation land as the first sample.
3. If the routine already has a hook in the same repository: `PATCH /repos/{repo}/hooks/{id}` with the
   new `config` (url, secret, `content_type: json`, `insecure_ssl: "0"`) and events. Otherwise
   `POST /repos/{repo}/hooks` (`name: web`, `active: true`), and delete the old hook in the other
   repository if there was one (best effort, see below). The request body goes on stdin
   (`gh api --method … --input -`): the address and secret are never in a command line.
4. Store `hookId`. If the routine is gone or changed meanwhile, delete the new hook.
5. Answer: repository, events, "GitHub sent a test event" when the ping sample is there; never the
   address or secret. GitHub refusals (no admin, 422 duplicate or the 20-hook limit, network) are
   passed on as GitHub's `message`, with the routine left as step 2 made it (hook not set), so the
   tool can simply be called again.

Calling GitHub: a small module `routines/github.ts` spawns `gh api` with
`Accept: application/vnd.github+json`, `GH_PROMPT_DISABLED=1`, a 15 s timeout and a capped output;
an injected runner in tests.

### Leaving GitHub

- Deleting the routine, `routine_event_address` with another scheme, or `routine_update` turning the
  routine into a scheduled one deletes the hook (`DELETE /repos/{repo}/hooks/{id}`) after the
  database change. If GitHub refuses, the hook stays with a dead address (GitHub logs failed
  deliveries, nothing else happens); the tool's answer, or the page's error, names the repository so
  the owner or the coworker can remove it. No retry queue: no users yet.

### New address on the page

- `bots.v2.newRoutineAddress` on a `github` routine does step 2 and the `PATCH` of step 3 with the
  stored repository and events; it shows nothing (nothing to paste). The confirm text for such a
  routine: "The current address stops at once. 1ma updates it in GitHub." On a GitHub refusal the
  page shows "GitHub refused the new address: <reason>."
- `bots.v2.setRoutineSenderKey` refuses a `github` routine; the page shows no key button for it.
- Signature row: `GitHub: <owner/repo> · <events>` (`*` reads "all events").

### Redelivery (tool `routine_github_redeliver`)

GitHub does not retry, so events sent while the server or tunnel was down are lost unless
redelivered. `routine_github_redeliver({ routine })` lists the hook's deliveries of the last 3 days
(`GET /repos/{repo}/hooks/{id}/deliveries`, paged), takes those whose status is not 2xx and whose
`guid` has no later 2xx delivery, and redelivers each
(`POST …/deliveries/{id}/attempts`). It answers how many it redelivered. Dedupe makes a second call
harmless. Any turn may call it (it shows nothing and changes only what GitHub resends).

### Too large

- A body over 64 KB keeps the `413`; it is now counted (`tooLarge`) and shown in the page's existing
  "Over the limit" number and in `routine_events`, so a lost big `push` is visible.

### Agent text

- `routine_create`/`routine_github_connect` descriptions tell the agent: for GitHub, create the event
  routine, then `routine_github_connect` with the repository and the events the owner's words need;
  the ping is the first sample; build conditions on `headers.x-github-event` and `body.action`; pick
  only the fields the task needs.

## Tests (each seen red)

- Signature: good, wrong, missing, malformed (`sha1=`, short hex) headers; wrong ones give the same
  `404` and store nothing; a body changed by one byte fails.
- `ping` stored as a sample in setup; outside setup `filtered`, also with conditions that match every
  event.
- Connect: the fake runner sees the address and secret only on stdin, never in its argv; the routine's
  new token works and the old one gets `404`; a GitHub failure leaves `hookId: null` and a useful
  message; no admin is refused before anything changes; same repository patches, another repository
  creates and deletes the old hook.
- Deleting the routine and switching its scheme delete the hook; a GitHub failure there is reported.
- New address RPC on a `github` routine patches the hook and returns no address; sender key refused.
- `tidy` keeps a `github` routine's key file.
- Redeliver picks only failed guids without a later success and pages through.
- `413` counted as `tooLarge`.
- e2e (GitHub Actions): a fake `gh` on the server's `PATH` records calls and the stdin body; the test
  connects a routine, reads the secret and address the fake received, sends a signed `issues` event
  and a `ping` through the gateway, and sees the samples.

## Order

One PR on branch `bb/coworker-events-4-github`: tests first, `pnpm run check`, `pnpm run build`, e2e
in GitHub Actions, review by GPT Astra (high: inbound traffic and a write to GitHub), merge, release
to this server and a Desktop release. Owner check: connect a repository the owner names, see the
`ping` sample, delete the test routine and see the hook gone from GitHub.

## Not in this part

Organisation hooks; GitHub Apps; a login of its own per user (Connections step); the Meta preset (4b).
