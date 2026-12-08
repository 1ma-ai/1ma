# Coworker routines: schedules and events

08.12.2026. Step 1 of four on the way to selling 1ma with full coworkers (owner's order, 08.12):

1. routines: schedules and events (this plan);
2. Connections: a catalog of external systems;
3. approvals for outward actions, with an audit;
4. coworker templates from `anthropics/knowledge-work-plugins` (Apache-2.0) and
   `msitarzewski/agency-agents` (MIT).

Research: `research-*.md`, `research2-*.md`, `research3-automations-seams.md` and the independent
review `fable-plan-review.md` in the bots thread's storage (thr_cyn4p5s7r3). Revision 2 of this plan
takes in that review: all six blockers and the important findings, each checked against the code.

## Owner's decisions (08.12.2026)

- Start with schedules and events: «это ядро всех ботов, потому что со временем они будут работать
  автономно». Coworkers run on the owner's always-on Linux server.
- Events are real (pushed by the system), not only «a check every N minutes».
- The way in from the internet is our own gateway on frp (Apache-2.0) on a separate small Contabo VPS
  in the EU, at `hooks.1ma.ai` (DNS at name.com). No Cloudflare: «зачем я буду работать на cloudflare,
  если можно сразу надежно?». The owner chose the separate server over opening the current one
  (08.12): the current server sits in a closed internal network and stays closed. This is the first
  piece of the 1ma gateway in `2026-11-25-1ma-cloud-and-teams.md` and can later serve clients.
- Design uses only the current bb/1ma components: «не придумывай ничего! Я хочу чтобы дизайн был
  простым и эффективным».
- The plan is reviewed deeply and independently before any code (Fable, done 08.12).
- First users: the Marketing project (`proj_v2xkjge6nt`) with the SEO, Таргет, Крео and Рассылка
  coworkers.

## Why not bb Automations, and what we take from it

bb's built-in Automations was studied in `research3-automations-seams.md` and checked again by the
review. We do not build on it as a service:

- it spawns tasks without `pluginMetadata`, so a run cannot be bound to a coworker except by reading
  a text marker in its first message, which the repo rules forbid;
- its RPC is private, unversioned and strict, so every bb release could break us;
- it has no events, and agent runs have no timeout.

We do not write the hard parts from scratch either. bb is MIT. Copied verbatim into
`plugins/1ma-bots/src/routines/`, with their tests, in a separate commit with `UPSTREAM.md` naming bb
commit `a08e1165` (desktop-v0.50.1): `schedule-helpers.ts` (cron and next-run arithmetic on
`cron-parser` ^5, MIT), `retry-handoff.ts` (waiting for provider-retry's decision) and its small
helpers. The data layer (`data.ts`, 1043 lines of automations' own schema) is not copied: we follow its
design (compare-and-set claim, single-flight index, coalesced catch-up, startup reconcile) and write it
in the 1ma-bots store's style, scoped by owner like every other table there. A file rewritten by 80%
would cost work at every bb release.

Heavier open-source schedulers were weighed and rejected: Temporal (needs its own cluster), BullMQ
(needs Redis), Trigger.dev (a whole platform), n8n (not open source for embedding).

## What the owner sees

A new section **Routines** on the coworker's page, below the Save bar, next to **Activity**. It has
its own buttons and saves each change at once; it is not part of the page's form. Components are the
ones the page already uses: `Field`, `Input`, `Textarea`, the native select of the Section field,
`Button`, `ConfirmDeleteDialog`, the checkbox rows of "Can write to" and the Activity list. Words
follow bb Automations: Schedule, One time, Run now, Pause, Resume, Next run, Succeeded, Failed,
Skipped.

- **The list:** one row per routine: name, when it runs, next run, a checkbox **On**, and a state
  when it is not plain: Waiting for you, Queued, Paused (with the reason). A row opens to show the
  last runs (date, status, link to the task) and **Run now**, **Edit**, **Delete**.
- **Add routine** opens in place:
  - Name.
  - When: Every day, Every week, Every month (days 1–28 or Last day), One time, Custom schedule
    (cron, at least 15 minutes apart, with the next three run times shown), or Event from another
    system.
  - Time and day. Time zone: the browser's, stored with the routine and shown under the field.
  - What to do: the message the coworker gets, like the First message field.
  - For events: which fields of the event the coworker may read (none by default), and at most N
    runs an hour (default 10).
- **Turning on** needs the coworker's New tasks to name a project, a model and a permission mode;
  otherwise the checkbox explains what to set. A routine never takes "the last time" values.
- **Event routines** show, after saving, the address to paste into the other system
  (`https://hooks.1ma.ai/…`) once in full, a **Copy** button and **New address**, which invalidates
  the old one.
- **A routine proposed by the coworker** is off and shows "Proposed by the coworker" with what it
  will do: the message, the schedule, the project and the permission mode. The owner turns it on
  with the same checkbox.
- **Settings → 1ma Coworkers:** one switch **Pause all routines**.
- **Each run** is a normal task in the coworker's list, titled with the routine's name. A routine task
  that asks a question sends the owner a push and its row shows Waiting for you.

## How it works

### Data (1ma-bots store, migrations in its single list)

- `routines`: id, owner_id, bot_id, name, enabled, paused_reason, trigger (JSON: `schedule {cron,
  timezone}` | `once {runAt}` | `event {secretHash, fields, maxPerHour}`), message,
  proposed_by_thread_id, next_run_at, last_run_at, consecutive_failures, created_at, updated_at.
- `routine_runs`: id, owner_id, routine_id, trigger (`schedule` | `manual` | `event`), status
  (`queued` | `running` | `succeeded` | `failed` | `skipped` | `timed_out`), skip_reason, thread_id,
  start settings used (project, provider, model, permission mode), event_id, payload (capped, kept 30
  days), scheduled_for, started_at, finished_at. History: the last 200 per routine.
- Removing a coworker deletes its routines and runs in the store's `remove`. A hidden coworker's
  routines pause (a routine task would show it again).

### Scheduler (a `background.service` in 1ma-bots)

- A sweep every 15 s claims due routines with a compare-and-set on `next_run_at`; one run at a time
  per routine (unique partial index); at most 2 routine tasks running on the server at once; due
  routines start a few seconds apart.
- Catch-up after downtime: missed slots collapse into one run, and only if it is late by less than the
  routine's catch-up window (default: one interval, at most 24 h); otherwise `skipped: missed`.
- A run starts through `launch` (`plugins/1ma-bots/server.ts`) with the coworker's New tasks
  settings, the routine's name as title, actor kind `routine`, and `routineRunId` in `pluginMetadata`
  beside the start token, so a crash between spawn and saving re-attaches the task at startup.
- A run is done when the coworker's task is quiet by the plugin's existing test (idle, no question
  card, empty queue, sub-tasks quiet), not at the first `thread.idle`.
- Timeout: 60 minutes counted from `thread.active`, not from the claim. On timeout the task is
  stopped (`threads.stop`), then the routine is released. A task still `pending` (held by the task
  limit or the memory gate) does not time out; the next slot is recorded `skipped: previous run still
  waiting`. A task waiting on a question card holds its routine and pushes the owner once.
- Failures: a failed turn is not re-run by us. provider-retry already retries it in the same task
  (also after a subscription limit); the run stays `running` until provider-retry's decision says no
  retry is coming (`retry-handoff.ts`). We retry only a start that created no task (twice, after 30 s
  and 60 s). Configuration errors (no project, no folder, no message) pause at once. After 3 final
  failures in a row the routine pauses and the owner gets a push (`notifications.send`).
- Limits: custom schedules at least 15 minutes apart; a daily cap of routine runs per installation
  (default 50); at most 20 routines and 5 pending proposals per coworker.
- Succeeded routine tasks are marked done automatically, so a daily routine does not fill the list.
  Workplace "branch" makes a new worktree per run: the form warns and suggests "folder".

### Events

- One fixed plugin route `POST /api/v1/plugins/1ma-bots/http/hooks` (`http.route`, auth `none`,
  meant for verified webhooks): bb matches plugin routes by exact path, so the routine id and secret
  travel in the query (`?r=…&k=…`); the local Caddy rewrites the public `/hooks/<id>/<secret>` to it.
  `GET hooks` is reserved for vendor challenges (Meta).
- The 32-byte secret is stored as SHA-256. A wrong id and a wrong secret answer the same bare 404.
  Every error is caught; nothing from an error reaches the caller.
- The handler reads at most 64 KB from the stream itself (bb has no body limit) and keeps the raw body
  for later signature checks.
- Every accepted event is stored first as a `queued` run and answered 202; runs drain in order through
  the same single-flight. A routine that is off or paused answers 200 and records `skipped`. Over
  the hourly limit: `skipped` with the reason. The queue per routine is bounded (100).
- Duplicates: by the sender's delivery id when it has one; a same-body hash only within 60 seconds.
- **Outside text is not trusted.** The coworker gets the routine's message and only the fields the
  owner allowed (default: none, just "an event arrived"), each truncated, quoted as data. An event
  routine cannot run with permission mode `full` unless the owner ticks "Allow full access for event
  runs". Sources that carry customers' own text (leads, messages) wait for the approvals step (3).
- Vendor signatures (Bitrix24, amoCRM, msg8, Meta) are added per system in the Connections step.

### Gateway (`hooks.1ma.ai`)

- VPS (Contabo, EU, smallest Cloud VPS): only `frps`, as a pipe. It forwards TLS untouched by name
  (frp `https` proxy, SNI pass-through), so the VPS never sees addresses, secrets or payloads; a
  compromised VPS means an outage, not forged events. Set up by a cloud-init script the owner pastes
  when ordering.
- Linux server: `frpc` connects out to the VPS with a token; a local Caddy (Apache-2.0) ends TLS
  (certificate by TLS-ALPN-01 through the same tunnel), allows only `POST /hooks/<id>/<secret>` (and
  the reserved GET), caps the body at 64 KB, limits the rate per source, retries while the plugin
  reloads, and forwards to the plugin route. Both run as user systemd services: two long-lived
  programs on this server, for this purpose only, named to the owner before part 3.
- **The tunnel never reaches the 1ma server port**: the local API answers requests without an
  `Origin` header (checked 08.12: `GET /api/v1/projects` = 200), so only Caddy's allow-list is
  reachable. Plugins run inside the bb server process and the SDK has no listen API, so no
  plugin-owned port.

### Agent side

- Coworker tools `coworker_routines` (its routines and last runs) and `coworker_routine_propose`
  (create a routine, always off).
- Only the owner turns a routine on, edits its trigger or deletes it, from the page. Accepting a
  proposal has no CLI command. CLI for the owner and the superagent: `1ma coworker routines
  <coworker>` and `1ma coworker routine run|pause|resume <id>`; these refuse when called from a
  coworker's task. Until login and approvals exist this check is advisory (the caller states its
  task), and the plan says so.
- A task started by a routine, and every task below it, cannot propose routines; the check follows
  task ancestry, not the run's status, and survives history pruning.

## Order of work

0. **Spike, one day, no product code:** prove on this server a task held `pending` by the limit and
   the memory gate, a task waiting on a question card, provider-retry's decision after a failed turn,
   `cron-parser` at the DST changes in Europe/Warsaw, and a certificate through frp SNI pass-through
   (in GitHub Actions with frps, frpc, Caddy and a test certificate authority; the real certificate
   is proven in part 3).
1. **Schedules.** Data, scheduler, the Routines section, tools, CLI, limits, tests, release. Then the
   owner turns on the SEO weekly check.
2. **Events.** The hooks route, the queue, field allow-list, limits, duplicates, tests, release.
3. **Gateway.** Cloud-init script, the owner orders the VPS and adds the `hooks` A record at name.com,
   frpc and Caddy on the Linux server, an end-to-end check with a test event from outside.

Each part is one PR: unit tests seen red, e2e in GitHub Actions, one independent review
(`reviewer-deep`: inbound traffic and autonomy), then release.

### Tests that must exist (each seen red)

Part 1: a failed turn with a queued provider retry is not re-run; a subscription limit does not pause
the routine; a pending task does not time out and the next slot is skipped; timeout stops the task
before releasing; a question card notifies once and holds; a crash after spawn re-attaches by run id;
downtime of 3 slots gives one run, outside the window none; DST spring and autumn in Europe/Warsaw; a
run uses New tasks and never the last conversation; a removed or hidden coworker; a proposal cannot be
enabled from a task; a routine task and its sub-tasks cannot propose; minimum interval and daily cap.

Part 2: an event during a run is queued, not lost; wrong id and wrong secret answer the same 404; a
body over 64 KB is cut before parsing; hourly cap; only allowed fields reach the coworker; event runs
refuse `full` without the owner's tick.

Part 3: the listener forwards nothing but `POST /hooks/…` (and the reserved GET).

## Not in this plan

- Persistent connections (Telegram long polling, IMAP IDLE) and vendor signatures: Connections step.
- Approvals and the audit of outward actions: step 3.
- Budgets in money per coworker: needs per-task cost data, later.
- Moving routines between servers, and clients' gateways: the cloud-and-teams plan.

## Owner checks

- The mockup in chat before any code.
- After part 1: a routine on SEO, Run now, then one scheduled run.
- After part 3: a test event sent from outside reaches the coworker.
