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

- `EventSignature` gains `{ scheme: "github"; keyId?; repo; events; hook: { repo; id } | null }`.
  `repo` and `events` are what the routine should receive; `hook` is the webhook that is actually
  installed in GitHub, kept until GitHub confirms it is gone, so it can always be updated or removed.
- The secret is 32 random bytes, hex (as n8n), made by 1ma, kept in the routine's key file like the
  Standard Webhooks key (`keys.ts`), never returned by any tool or RPC.
- Verification on the untouched bytes: `X-Hub-Signature-256` must be `sha256=` and 64 hex digits;
  HMAC-SHA256 with the secret; `timingSafeEqual`. Missing or wrong: the same bare `404` as now. A
  `github` routine without a key (not connected yet) takes nothing.
- Dedupe keys on `X-GitHub-Delivery` (already in `DELIVERY_HEADERS`). For `github` routines a
  delivery id is kept 4 days instead of 1, longer than GitHub's 3-day redelivery window, so a
  redelivery of an event already taken is `duplicate` at any time GitHub allows it, and one that
  never arrived is taken.
- `ping` (header `X-GitHub-Event: ping`, after a good signature): in setup it is stored as a sample,
  so the coworker sees at once that GitHub reaches the routine; outside setup it is answered
  `202 {"status":"filtered"}`, counted as filtered, and never starts a run, whatever the conditions.
- The address is still scrubbed from bodies and headers (ping carries it).
- `tidy` keeps the key files of `github` routines too (`signingKeyFiles` today selects only
  `standard-webhooks`).

### No address in chat

- `routine_create` gains `github: { repo, events }` (with `onEvent: true`). Such a routine is saved
  with `scheme: "github"`, no token and no key: its answer names the routine and says the next step
  is `routine_github_connect`; it never contains an address.
- `routine_event_address` on a `github` routine refuses unless `signature` is given (`none` or
  `standard-webhooks`), which leaves GitHub (below); it then issues and shows an address as today.
  Without `signature` it points to `routine_github_connect`.
- No path prints a `github` routine's address: not the connect tool, not its refusals, not the page.

### Connecting a repository (tool `routine_github_connect`)

`routine_github_connect({ routine, repo?, events? })`, only in a turn the owner wrote themselves (it
makes a new address and writes to GitHub). `repo` is `owner/name` (`^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$`,
always on `github.com`); events are GitHub event names (`^[a-z_]+$`, 1–20) or `["*"]`. Left out, the
routine's stored `repo`/`events` are used. An event routine of another scheme becomes `github` here.

GitHub operations of one routine run one at a time (a per-routine lock in the plugin process: the
tool, the page's New address and deletion all take it).

1. `GET /repos/{repo}` must show `permissions.admin: true`; otherwise the tool says the connected
   GitHub account cannot add webhooks to that repository, and nothing changes. No `gh` or no login:
   one line, as bb's own GitHub plugin says.
2. Make a new token and a new secret; in one transaction store the token hash, the key id, `repo` and
   `events`, keeping `hook` as it is (`issueAddress`: the filter stays, setup opens only when there
   is no filter yet). The old address stops at once. Committing before GitHub is called lets the
   `ping` land as the first sample.
3. Find the hook to update: `hook` if it is in the same repository; otherwise any hook of the
   repository whose `config.url` starts with `https://hooks.1ma.ai/h/<routineId>/` (a POST whose
   answer was lost, or a routine moved back), from `GET /repos/{repo}/hooks`. Found: `PATCH` its
   config (url, secret, `content_type: json`, `insecure_ssl: "0"`) and events, and delete any other
   such hooks in that repository. None: `POST /repos/{repo}/hooks` (`name: web`, `active: true`).
   Bodies go on stdin (`gh api --method … --input -`): the address and secret are never in a command
   line.
4. Store `hook = { repo, id }` only if the routine's key id is still the one this call made (a later
   call or a deletion meanwhile owns the routine now; it reconciles the same way). If the routine
   was deleted meanwhile, delete the hook this call created or patched.
5. If `hook` named another repository, delete that hook now (best effort, reported).
6. Answer: repository, events, and whether GitHub's test event has arrived; never the address or
   secret. A GitHub refusal (no admin, 422 duplicate or the 20-hook limit, network) is passed on as
   GitHub's `message`, cut to 200 characters and with any address replaced by `[address]`; the
   routine keeps step 2's state and the old `hook`, so calling the tool again finishes the job and
   deleting the routine still removes the hook.

Calling GitHub: a small module `routines/github.ts` spawns `gh api --hostname github.com` with
`Accept: application/vnd.github+json`, `GH_PROMPT_DISABLED=1`, a 15 s timeout and a capped output;
an injected runner in tests. The server's login needs `repo` (or `admin:repo_hook`): the hook must
be deletable, which `write:repo_hook` does not allow.

### Leaving GitHub

- Deleting the routine (tool or page), deleting its coworker (all its routines at once), or
  `routine_event_address` with another scheme deletes the installed hook
  (`DELETE /repos/{repo}/hooks/{id}`) after the database change. Coworker deletion collects the
  hooks of its routines before removing them. If GitHub refuses, the hook stays with a dead address
  (GitHub logs failed deliveries, nothing else happens); the answer, or the page's error, names the
  repository so it can be removed there. No retry queue: no users yet.
- An event routine still cannot become a scheduled one (`routine_update` refuses, unchanged).

### New address on the page

- `bots.v2.newRoutineAddress` on a `github` routine runs the connect steps 2–6 with the stored
  repository and events; it shows nothing. The confirm text for such a routine: "The current
  address stops at once. 1ma updates it in GitHub." On a GitHub refusal the page shows "GitHub
  refused the new address: <reason>." (the same cut and scrubbed message).
- `bots.v2.setRoutineSenderKey` refuses a `github` routine; the page shows no key button for it.
- Signature row: `GitHub: <owner/repo> · <events>` (`*` reads "all events").

### Redelivery (tool `routine_github_redeliver`)

GitHub does not retry, so events sent while the server or tunnel was down are lost unless
redelivered. `routine_github_redeliver({ routine })` reads the hook's deliveries of the last 3 days
(`GET /repos/{repo}/hooks/{id}/deliveries`, all pages first), groups them by `guid`, and for each
`guid` with no 2xx attempt whose latest attempt failed for a passing reason (no answer, `429`,
`5xx`) asks GitHub to redeliver it once (`POST …/deliveries/{id}/attempts`). It answers how many
redeliveries GitHub accepted (not that they arrived) and how many it left (`404`, `413`: they would
fail again), so a big event GitHub could not hand over is visible. With 4-day dedupe a second call
or an event that had in fact been taken gives no second run. Any turn may call it.

### Too large

- A body over 64 KB keeps the `413` (from the gateway or the intake). No counter in 1ma: the gateway
  refuses a declared-length body before 1ma sees it, so 1ma could not count it honestly. GitHub's own
  delivery list shows it, and `routine_github_redeliver` reports it.

### Agent text

- `routine_create`/`routine_github_connect` descriptions tell the agent: for GitHub, create the event
  routine with `github`, then `routine_github_connect`; the ping is the first sample; build
  conditions on `headers.x-github-event` and `body.action`; pick only the fields the task needs.

## Tests (each seen red)

- Signature: good, wrong, missing, malformed (`sha1=`, short hex) headers; wrong ones give the same
  `404` and store nothing; a body changed by one byte fails; a `github` routine without a key takes
  nothing.
- `ping` stored as a sample in setup; outside setup `filtered`, also with conditions that match every
  event.
- No address in chat: the transcripts of `routine_create` with `github`, of connect (success and each
  refusal) and of `routine_event_address` without `signature` contain no token.
- Connect: the fake runner sees the address and secret only on stdin, never in argv; the new token
  works and the old one gets `404`; no admin is refused before anything changes; same repository
  patches; another repository creates, then deletes the old hook.
- Handle kept: a refused PATCH keeps `hook`; retry patches it; deletion then deletes it. A POST that
  succeeded remotely but timed out is found by its address prefix on retry and patched, not doubled.
  Page rotation, then a second rotation, patch the same hook.
- Races: a PATCH delayed across a rename and across a second rotation leaves exactly one hook,
  carrying the current address and secret, and `hook` set.
- Deleting the routine (tool and page), deleting its coworker, and switching scheme delete the hook;
  a GitHub refusal there is reported with the repository.
- New address RPC on a `github` routine returns no address; sender key refused.
- `tidy` keeps a `github` routine's key file.
- Dedupe: the same `X-GitHub-Delivery` at +36 h is `duplicate` (one run); at +5 days it is taken.
- Redeliver: pages read before posting; one request per unresolved `guid` with several failed
  attempts across pages; `404`/`413` left and counted; accepted vs left reported.
- e2e (GitHub Actions): a fake `gh` on the server's `PATH` records calls and the stdin body; the test
  creates a GitHub routine, connects it, reads the secret and address the fake received, sends a
  signed `ping` and a signed `issues` event through the gateway, sees the samples, sets a condition
  on `issues`/`opened`, and sees one run start for a signed `issues` event and none for a resent
  delivery id.

## Order

One PR on branch `bb/coworker-events-4-github`: tests first, `pnpm run check`, `pnpm run build`, e2e
in GitHub Actions, review by GPT Astra (high: inbound traffic and a write to GitHub), merge, release
to this server and a Desktop release. Owner check: connect a repository the owner names, see the
`ping` sample, open a test issue and see the coworker's run start, then delete the test routine and
see the hook gone from GitHub.

## Not in this part

Organisation hooks; GitHub Apps; a login of its own per user (Connections step). The Meta preset (4b)
is dropped (owner, 13.12).

## Review (GPT Astra, high, 12.12, on f866781)

Changes needed, six findings (`astra-github-plan-report.md` in the bots thread's storage). All taken
into this revision: no address in chat (`routine_create` with `github`, address tool refuses
without `signature`); the installed hook kept apart from the wanted one and found by address prefix
after a lost answer; one GitHub operation per routine at a time, completion checked by key id;
coworker deletion removes hooks; 4-day dedupe for GitHub and one redelivery per unresolved `guid`;
the too-large counter dropped (the gateway refuses first) in favour of GitHub's delivery list.
