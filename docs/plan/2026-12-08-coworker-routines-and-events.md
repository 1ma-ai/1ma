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
Revision 4 takes in the code spikes `spike-a-report.md` and `spike-b-report.md` (same storage).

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
- Agents set routines up from chat, and a routine an agent creates waits for one click on a
  confirmation card in that chat (08.12, «Да, с карточкой»).
- The sidebar keeps coworkers in their own block at the top: they are permanent, while tasks are
  grouped by project and deleted when no longer needed (08.12). Showing coworkers inside their
  project is backlog issue #68.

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

## Agents set everything up

Owner's rule (08.12): «критически важно, чтобы все расписания, хуки, автоматизации могли настраивать
сами агенты внутри 1ма. Потому что никто не хочет разбираться как это все работает. Все хотят просто
открыть новый тред в 1ма, выбрать опус и написать — сделай автоматический еженедельный отчет по
таргетингу». The chat is the main way to create and change routines; the page is for seeing them,
switching them off and on, and running one now.

- **Tools in every 1ma task**, whatever the provider and model: `routine_list`, `routine_create`,
  `routine_update`, `routine_pause`, `routine_delete`, `routine_run_now`, and for events
  `routine_event_address` (a new address, shown once). Tool descriptions carry the rules, so the agent
  needs no knowledge of how routines work. 1ma-bots' `configure` today returns tools only for coworker
  tasks (`server.ts:707-718`); it returns the `routine_*` tools in both branches. bb hands the selected
  tools to Claude Code, Codex and ACP providers alike (spike A, §2). A running session gets them only
  when it next starts or resumes; until then `1ma coworker call routine_…` covers it.
- **Flow:** the owner writes «сделай еженедельный отчёт по таргетингу». The agent finds the right
  coworker (`coworker_find`; it suggests creating one when none fits), drafts the routine (name,
  coworker, schedule in the owner's time zone, what to do) and calls `routine_create`. 1ma shows the
  owner a confirmation card in that chat with exactly what will run: coworker, schedule, project,
  model, permission mode and the message. One click turns it on. Changes and deletions go the same
  way. For an event routine the agent then tells the owner where to paste the address, or, once the
  Connections step exists, registers it in the other system itself.
- **Who may not:** a task started by a routine or an event, every task below it, and a task working
  on a letter from another coworker can only create routines that are off (proposals). They never
  turn one on, change a trigger or delete. Only a turn the owner opened (`ownerTurnOf`) in a task
  outside routine lineage may turn a routine on. Lineage is 1ma-bots' own record
  (`routine_run_threads`), not bb's parent links or `pluginMetadata`: the task's own agent can change
  both, and archiving a parent detaches its children (spike A, §3).
- **Plain automations** (not tied to a coworker) stay bb's own: agents already create them with the
  `1ma automation` CLI and its skill.

## What the owner sees

The look copies bb's own Automations pages: the same list rows, switch, menu, detail page and runs
list, with no new components. The mockup is two screenshots of the real Automations pages with
routine data put in (`reports/routines-list.jpg`, `reports/routine-detail.jpg` in the bots thread's
storage).

- **Coworkers → Routines:** a tab next to the coworkers list (as Installed and Browse on
  Automations), with the same search, filter and sort. One row per routine: the coworker's avatar,
  name, "coworker · project", when it runs, the next run or a state (Waiting for you, Queued, Paused
  with the reason, Proposed by the coworker), a switch, a menu (Run now, Pause, Delete) and an arrow
  to the detail. **New routine** opens a new task with that coworker, already asking what to do and
  when.
- **The routine's page**, as an automation's page: name, coworker and project, schedule, next run,
  the switch; **What to do** with the message and below it the coworker, project, model and the time
  limit; **Runs** with date, status, length and a link to the task. For an event routine: the address
  (shown once), Copy, New address, and which event fields the coworker may read.
- **The coworker's page** shows a line with its routines and a link to the tab.
- **Turning on** needs the coworker's New tasks to name a project, a model and a permission mode;
  otherwise the switch says what to set. A routine never takes "the last time" values.
- **Settings → 1ma Coworkers:** one switch **Pause all routines**.
- **Each run** is a normal task in the coworker's list, titled with the routine's name. A routine
  task that asks a question sends the owner a push and its row shows Waiting for you.
- Limits from the owner's view: schedules at least 15 minutes apart; Every month on days 1–28 or the
  last day; time zone of the browser, stored with the routine; events at most N runs an hour
  (default 10).

## How it works

### Data (1ma-bots store, migrations in its single list)

- `routines`: id, owner_id, bot_id, name, enabled, paused_reason, trigger (JSON: `schedule {cron,
timezone}` | `once {runAt}` | `event {secretHash, fields, maxPerHour}`), message,
  proposed_by_thread_id, next_run_at, last_run_at, consecutive_failures, created_at, updated_at.
- `routine_runs`: id, owner_id, routine_id, trigger (`schedule` | `manual` | `event`), status
  (`queued` | `running` | `succeeded` | `failed` | `skipped` | `timed_out`), skip_reason, thread_id,
  start settings used (project, provider, model, permission mode), event_id, payload (capped, kept 30
  days), scheduled_for, started_at, finished_at. History: the last 200 per routine.
- `routine_run_threads`: owner_id, thread_id, run_id. Written at `thread.created` for the run's task
  and for every task created below a task already in it; rows live as long as the run.
- Removing a coworker deletes its routines and runs in the store's `remove`. A hidden coworker's
  routines pause (a routine task would show it again).

### Scheduler (a `background.service` in 1ma-bots)

- A sweep every 15 s claims due routines with a compare-and-set on `next_run_at`; one run at a time
  per routine (unique partial index); at most 2 routine tasks running on the server at once; due
  routines start a few seconds apart.
- Catch-up after downtime: missed slots collapse into one run, and only if it is late by less than the
  routine's catch-up window (default: one interval, at most 24 h); otherwise `skipped: missed`. bb
  Automations coalesces the same way (`sweep.ts` sets the next run from now); missed slots are never
  replayed.
- Time zones: a schedule is stored as cron plus an IANA zone and computed by `cron-parser` as bb's
  `computeNextScheduledTime` does. The wanted behaviour at the clock changes is fixed by tests, not by
  the library: a local time that does not exist (spring, 02:00–02:59 in Europe/Warsaw) runs once, right
  after the gap; a local time that happens twice (autumn) runs once; hourly and 15-minute schedules
  keep real-time spacing. Where `cron-parser` differs, `schedule.ts` corrects it. Spike B could not run
  these cases (the heavy queue stayed busy), so they are first written as part 1's unit tests.
- A run starts through `launch` (`plugins/1ma-bots/server.ts`) with the coworker's New tasks
  settings, the routine's name as title, actor kind `routine`, and `routineRunId` in `pluginMetadata`
  beside the start token, so a crash between spawn and saving re-attaches the task at startup.
- A run is done when the coworker's task is quiet by the plugin's existing test (idle, no question
  card, empty queue, sub-tasks quiet), not at the first `thread.idle`. A task with an open plugin card
  can be `idle`, so "no question card" means `hasPendingInteraction` is false (as `keepsOpen` in
  `src/branch.ts`). bb has an event only for a card opening (`interaction.pending`), none for its
  answer, so the plugin re-reads the task on `experimental_thread.events`.
- Timeout: 60 minutes counted from `thread.active`, not from the claim. On timeout the task is
  stopped (`threads.stop`), then the routine is released. A task still `pending` (held by the task
  limit or the memory gate) does not time out; the next slot is recorded `skipped: previous run still
waiting`. A task waiting on a question card holds its routine and pushes the owner once.
- Failures: a failed turn is not re-run by us. provider-retry already retries it in the same task
  (also after a subscription limit). On `turn.failed` the scheduler asks provider-retry's
  `decision.get` for that `requestId`: `retry` keeps the run open, `decline` ends it as failed, and
  no plugin or no decision within 60 s ends it as failed. That RPC is experimental and unversioned, so
  the call lives in one module (`retry-handoff.ts`, after bb's) with its own tests; in bb's copy
  `re-run` means "no retry coming", which for us is a final failure. We retry only a start that
  created no task (twice, after 30 s and 60 s). Configuration errors (no project, no folder, no message) pause at once. After 3 final
  failures in a row the routine pauses and the owner gets a push (`notifications.send`).
- Limits: custom schedules at least 15 minutes apart; a daily cap of routine runs per installation
  (default 50); at most 20 routines and 5 pending proposals per coworker.
- Succeeded routine tasks are marked done automatically, so a daily routine does not fill the list.
  They are never archived by the scheduler: archiving would detach their sub-tasks.
  Workplace "branch" makes a new worktree per run: `routine_create` tells the agent so, and the agent
  suggests "folder" to the owner.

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
- bb's own frp client (`packages/frp-client`) is not reused (spike A, §6): it is a private workspace
  package that downloads and supervises `frpc` inside the bb server with a fixed `http` proxy for bb's
  Connect. We run the upstream `frpc` binary, pinned by checksum as bb does.
- Linux server: `frpc` connects out to the VPS with a token; a local Caddy (Apache-2.0) ends TLS
  (certificate by TLS-ALPN-01 through the same tunnel), allows only `POST /hooks/<id>/<secret>` (and
  the reserved GET), caps the body at 64 KB, limits the rate per source, retries while the plugin
  reloads, and forwards to the plugin route. Both run as user systemd services: two long-lived
  programs on this server, for this purpose only, named to the owner before part 3.
- **The tunnel never reaches the 1ma server port**: the local API answers requests without an
  `Origin` header (checked 08.12: `GET /api/v1/projects` = 200), so only Caddy's allow-list is
  reachable. Plugins run inside the bb server process and the SDK has no listen API, so no
  plugin-owned port.

### Agent side (details)

- The confirmation card is `bb.ui.requestInput` in the task that called the tool, rendered by a
  `pendingInteraction` slot in 1ma-bots' app, as bb's `ask-user-question` plugin does (spike A, §1).
  `routine_create` saves the routine off and opens the card; the tool call is detached, so the agent
  gets "shown to the user" at once and the real result later. Confirm turns the routine on; Cancel,
  a timeout (24 h) or a server restart leave it off. Changes and deletions use the same card.
- Coworkers keep `coworker_routines` (its routines and last runs) in their own toolset.
- CLI for the owner and the superagent: `1ma coworker routines <coworker>` and
  `1ma coworker routine run|pause|resume <id>`; turning a routine on is never possible from a task
  that may not do it (above). Until login and approvals exist, the task identity a caller states is
  advisory, and the plan says so.
- The card guards against mistakes, not against an agent that sets out to get around it: agents run
  as the same user, can answer a plugin's card from the terminal, and a task they start from the
  terminal opens with an owner turn. Closing this needs a change in bb; the owner chose to keep it as
  is until there are client servers (09.12).

## Order of work

0. **Spike (done 08.12, from code):** task states, the confirmation card, tools for every provider,
   provider-retry's decision, lineage and frp-client are settled in `spike-a-report.md`. Still open
   and moved into the parts: the DST cases (part 1 unit tests), a live card in a Codex and an
   OpenCode task (part 1 e2e), what `threads.stop` does to a task still `pending` (part 1; the plan
   never stops a pending task), and a certificate through frp SNI pass-through (part 3, first in
   GitHub Actions with frps, frpc, Caddy and a test certificate authority).
1. **Schedules.** Data, scheduler, the Routines section, tools, CLI, limits, tests, release. Then the
   owner turns on the SEO weekly check.
   **Then, before events (owner, 09.12): a goal and a weekly review for each coworker.** A **Goal**
   field next to the role and instructions: one or two sentences with a measurable result («я
   заметил что когда даю агенту цель, работы в разы лучше становится»); the coworker sees it at the
   start of every task and every routine run. A weekly review routine ready for each coworker: it
   reads its week's tasks, tidies its memory and writes the owner two or three lines on what it
   learned and how it moved toward its goal; its instructions change only with the owner's yes (the
   rule of the superagent's memory, 06.12). A regular "move toward the goal" run is just another
   routine, not a feature. Mockup in chat before code.
   **Decided after the mockup (owner, 09.12):** «я хочу не усложнять сейчас этот функционал, чтобы он
   не тратил много токенов ... По дефолту точно держим отключеным, это экспериментальная функция.
   Цель сразу делаем всем, но думаю это вариативное поле». So the Goal is an optional field for every
   coworker (empty adds nothing to its instructions; only the owner changes it). The weekly review
   gets no code: it is one ordinary routine, "Weekly review", Sundays 20:00, tried first on the Meta
   ads coworker; it reads only the last turn of each task of the week, not whole tasks. The idea is
   LangChain's "dreaming" (Building persistent agents, 08.12.2026): a scheduled job that reviews
   recent work and updates memory so memory stays useful as it grows. After two or three weeks the
   owner decides whether other coworkers get it.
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
run uses New tasks and never the last conversation; a removed or hidden coworker; a routine task cannot
turn a routine on; a create from the owner's chat waits for the confirmation; a cancelled, timed-out
or restart-lost card leaves the routine off; a routine task and its sub-tasks create only proposals
that are off, also after a sub-task's parent link is changed or the run's task is archived; a letter
turn cannot turn a routine on; an idle task with an open card is not done; `decision.get` absent or
silent for 60 s ends the run as failed; minimum interval and daily cap.

Part 2: an event during a run is queued, not lost; wrong id and wrong secret answer the same 404; a
body over 64 KB is cut before parsing; hourly cap; only allowed fields reach the coworker; event runs
refuse `full` without the owner's tick.

Part 3: the listener forwards nothing but `POST /hooks/…` (and the reserved GET).

## Not in this plan

- Persistent connections (Telegram long polling, IMAP IDLE) and vendor signatures: Connections step.
- Approvals and the audit of outward actions: step 3.
- Budgets in money per coworker: needs per-task cost data, later.
- Moving routines between servers, and clients' gateways: the cloud-and-teams plan.
- Showing coworkers inside their project in the sidebar: backlog issue #68.

## Next step: Connections (direction, 09.12.2026)

Research `research5-oss-connectors.md` (same storage) studied T3 Code, Orca, Hermes Agent, OpenHands,
LibreChat and others. The owner's rule for this step: «давай сделаем просто и эффективно, усложнить
успеем в будущем» — 1ma has no outside users yet.

- Tokens live only on the server in the Connections plugin; it relays calls and adds the real token,
  so the model never sees it (the T3 Code and Orca pattern).
- The catalog is our own short hand-curated list, each entry pinned to an exact version; entry shape
  starts from the MIT catalog in `OpenHands/extensions` (`integrations/catalog`).
- A connection the owner adds is usable by the coworkers it is meant for, with no extra switches.
  Not now: per-coworker off-by-default grants, approvals that reset on a version change, hosted hubs
  that keep tokens (Composio and similar), and `public-apis` as a source.
- The connection-token refresh is guarded so two writers cannot burn a single-use refresh token
  (Hermes `tools/mcp/auth/storage.py`).

### Revision of 13.12.2026: tools, not ready connectors

The owner, after the GitHub preset: «Давай не усложнять. Клиент и сам вместе с агентом может себе
создать интеграции, мы должны дать ему инструменты для этого, а не готовое решение, по крайней мере
на данном этапе развития.» So this step gives the agent tools to build an integration with the
person in chat, instead of a hand-curated catalog and per-system presets:

- keys the person enters through a secure form, kept on the server as encrypted variables of the
  project, usable by every coworker and task of that project (owner, 13.12) and never shown in chat
  or logs;
- ready MCP servers, which belong to the host's user (Claude Code user scope or the owner's
  claude.ai connectors), not to one coworker or project, with the service's own login where it has
  one;
- a recipe the agent follows: study the system, ask for a key through the form, write and test a
  small script, wire it to an event or a schedule, show the owner the confirmation card;
- an owner check: the owner asks in chat to connect a system and the agent does it alone.

The bullets above (relay, catalog) are superseded where they conflict. The step gets its own plan
after research of bb and of how other agents do it, with a cross-family review before code.

## Owner checks

- The mockup in chat before any code.
- After part 1: a routine on SEO, Run now, then one scheduled run.
- After part 3: a test event sent from outside reaches the coworker.
