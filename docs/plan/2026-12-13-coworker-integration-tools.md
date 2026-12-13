# Coworker integrations: tools for the agent

13.12.2026. Step 2 of four (`2026-12-08-coworker-routines-and-events.md`, revision of 13.12). It
replaces the Connections catalog: the agent builds an integration with the person in chat, using
tools 1ma gives it, instead of 1ma shipping ready connectors.

## Owner's decisions (13.12.2026)

- «Клиент и сам вместе с агентом может себе создать интеграции, мы должны дать ему инструменты для
  этого, а не готовое решение, по крайней мере на данном этапе развития.»
- Standing: a non-developer describes the task in chat and the agent sets everything up
  (10.12); take what exists (bb, ready services) before writing our own; keep it simple, 1ma has no
  outside users yet.
- Keys are available to every coworker and task of one project (card, 13.12: «Всем в проекте»).
- Owner checks: Google Sheets and Telegram, «2 самых частых интеграции» (13.12).

## Research (13.12, files in the bots thread's storage)

`research-integration-tools-bb.md` (what bb and 1ma-bots offer, file:line) and
`research-integration-tools-market.md` (n8n, Zapier, Activepieces, Relevance, Lindy, OpenClaw,
Hermes, Claude, ChatGPT, Grok, Perplexity; MCP authorization spec).

- **What the others do.** Products for non-developers keep secrets out of the chat: a setup card or
  form collects the value (n8n `newCredential`, Relevance vault) or the vendor's own sign-in
  (Claude and ChatGPT connectors, Zapier). Where a vendor ships an MCP server, it is connected
  instead of writing code; own code covers the gaps and runs where the keys are. Inbound URLs
  carry a token or signature by default; a test run comes before going live. Open-source agents
  (OpenClaw, Hermes) keep keys in a `.env` the agent can read.
- **What bb already has.**
  - The secure form: `1ma secret request` (built-in `bb-plugin-secrets`) shows a password form in
    the task and writes a 0600 dotenv; values are single-line, at most 16 KiB.
  - Machine environment variables, global or per project, encrypted at rest and never returned:
    `1ma machine env set NAME --project <id>` reads the value from stdin; tasks of the project get
    it as `$NAME` from their next turn.
  - MCP: bb has no MCP config of its own. Claude Code tasks use Claude Code's own MCP servers on the
    host (user, project, local scope) and the owner's claude.ai connectors (this server's Claude
    Code tasks already list Google Sheets tools from a claude.ai connector); Codex uses its own
    config. `agents.configure` cannot add an MCP server.
  - Automations in script mode run a stored script on the server with the server's own environment:
    they get no project variables and their output never wakes a coworker, so they do not fit
    authenticated polling (Astra plan review, 13.12).
  - 1ma-bots already has event routines with an address on `hooks.1ma.ai` (`none` or
    `standard-webhooks`; GitHub through its own preset), scheduled routines and the one-click
    confirmation card.
- **What is missing.** A way to put a key from the form into the project's encrypted variables
  without the agent handling the value, and a written way of working that ties the pieces together.
  The agent can still print a variable it can read; isolating keys from the agent (a relay that adds
  them to calls) is much more work and stays out until a client needs it (as in OpenClaw and Hermes).

## Design

### 1. Keys

Spike A (13.12, bb-app 0.51): bb resolves a form renderer by the requesting plugin's id and the
renderer id (`Lb(e,t,n)` in the app bundle: `pluginId === t && id === n`), so 1ma-bots cannot open
the secrets plugin's form itself; the SDK gives plugins `projects.setMachineEnvironmentVariable`,
`threads.storageLocation` and `files.read` / `files.remove` on a task's host. So the key path is two
ready pieces and two small tools, with no new screen:

1. The agent calls `coworker_key_prepare({ names })` (in a terminal `1ma coworker call coworker_key_prepare`). 1ma-bots
   checks the names, resolves the task's project, and answers with a fresh single-use path in the
   task's storage (`integration-keys/<random>.env`, from `threads.storageLocation`). It records the
   handoff in the plugin's database (task, coworker, project, exact names, host and path; never a
   value), so it survives a restart. A new prepare in the same task removes exactly the previous
   handoff's file and replaces the record; nothing else in the task's storage is touched. Store
   takes the record at once, so two overlapping calls cannot both use it.
2. The agent runs `1ma secret request NAME… --write-env <path>`: the person types the values into
   bb's own secure form, which writes the 0600 file outside any project and git.
3. The agent calls `coworker_key_store({})` (in a terminal `1ma coworker call coworker_key_store`). 1ma-bots takes the
   task's open handoff, reads only that file on the task's host, and refuses unless it holds exactly
   the recorded names as `NAME=value` lines (the form keeps old lines in an existing file, so
   anything else means the file is not the fresh one). It then stores each value as a machine
   environment variable of the recorded project, with a note naming the coworker, and removes that
   file in the same call, also when a check or a write fails. The answer lists only names with
   added or replaced; values never reach the agent, a log or a message.

- Only from a coworker's task, and only in a turn the owner wrote themselves (as `routine_create` and
  `routine_github_connect`), so an agent cannot plant variables other coworkers' scripts read.
- Project: the task's actual project, read on the server (`threads.get`). Prepare, store, list and
  remove refuse when it differs from the coworker's own project (a task assigned from another
  project) or when it changed since prepare; nothing is stored and no file other than the handoff's
  is touched.
- Names: only `KEY_` followed by uppercase letters, digits and underscores, at most 128 characters
  (bb's own limit), for example `KEY_TELEGRAM_BOT_TOKEN`. The prefix keeps keys away from names that
  change how programs start or connect (`PATH`, `BASH_ENV`, `PYTHONPATH`, `HTTPS_PROXY`, provider
  and `BB_*` names); all names are checked before the form opens and again before the first write.
- `coworker_keys()` lists the project's `KEY_` variables with their notes, never values (bb keeps no
  dates for them).
- Removing a key: `coworker_key_remove({ name })`, owner-written turn only, `KEY_` names only.
- As everywhere until login and approvals exist, the task identity behind a CLI call is advisory
  (2026-12-08 plan, "turning a routine on"): the owner-turn check guards against mistakes, not
  against an agent that sets out to get around it.

### 2. Ready services (MCP)

No code. The recipe tells the agent to look for a ready connection first: the owner's claude.ai
connectors already available in Claude Code tasks, or a vendor's remote MCP server added with
`claude mcp add` at user scope. Spike B checks whether its sign-in (OAuth) can be finished from a
1ma task through bb's OAuth link card; if not, the recipe gives the owner the one step to do
in Claude (claude.ai → Settings → Connectors) and the agent continues after it. Codex coworkers get
ready services only through their keys and scripts for now.

### 3. The recipe

A skill in 1ma-bots, `coworker-integrations`, injected into coworker tasks with the existing
coworker skill. In order:

1. Ask what the person wants in one message only where the request leaves it open.
2. Ready connection first (claude.ai connector, vendor MCP); else the system's API with a key.
3. Keys only through `coworker_key_prepare`, the secure form and `coworker_key_store`; never ask for a key in chat; never print, echo or
   write a key; scripts read `$NAME`.
4. Scripts live in the coworker's project under `integrations/<system>/`, read keys from the
   environment, print no keys and carry no keys in git.
5. Test on real data before going live: one read, one harmless write the person expects (a test row,
   a test message), and show the result.
6. Inbound: an event routine (`routine_create` with `onEvent`) when the system signs with
   `standard-webhooks` or sends no signature but accepts a secret address, with conditions after a
   test event. A system that signs its own way is never connected as `none`: read it on a schedule
   instead (a scheduled routine, whose task has the project's keys), or stop and explain the limit.
   No webhooks at all: a scheduled routine too.
7. The person turns it on with the routine's confirmation card; say in two lines what was set up.

### 4. Owner checks (13.12 choice)

- **Telegram.** The owner asks a coworker in chat: "присылай мне уведомления в Telegram". The agent
  tells the owner the one BotFather step, takes the bot token through the secure form, finds the chat
  after the owner writes to the bot, sends a test message, and sets the coworker's routine to notify
  there.
- **Google Sheets.** The owner asks a coworker to read and add rows in a named sheet; the agent uses
  the claude.ai Google Sheets connector if present (else the sign-in step from part 2), reads the
  sheet and adds one test row the owner then sees.
- The screenshot check of an event routine page (left from the GitHub preset) is made on a routine
  the agent sets up here.

## Order of work

1. Spikes, in my own task. A: done, above. A2 (13.12): a project variable set through
   `1ma machine env set --project` reached a new terminal of a task of that project at once, is not
   in the running turn's shell, and is there in the next turn's shell; so the recipe tests a new key
   from a new project terminal or the next turn. B: this server's Claude Code
   tasks list the owner's claude.ai connectors (Google Sheets among them); whether a remote MCP
   sign-in can finish from a 1ma task is checked at the Google Sheets owner check, with the
   claude.ai Connectors step as the fallback.
2. One PR on `bb/coworker-integrations-direction` (this plan and the direction edits): tests first,
   `pnpm run check`, `pnpm run build`, e2e in GitHub Actions, review by GPT Astra (high: secrets),
   merge, release.
3. Owner checks above.

### Tests that must exist (each seen red)

- prepare and store refuse outside an owner-written turn and outside a coworker's task, and store
  nothing;
- a task whose project differs from the coworker's, or changed after prepare: nothing stored, no
  file other than the handoff's removed;
- names without `KEY_`, lowercase, longer than 128 or duplicated are refused before any write, also
  when the first name of the batch is valid;
- a handoff file with an extra or stale line, a missing name or a non-dotenv line refuses the whole
  file, nothing stored, the file removed; an unrelated file in the task's storage and an unrelated
  project variable stay unchanged;
- an interrupted handoff (prepare, no store) is cleaned by the next prepare; store without an open
  handoff refuses;
- stored values land in the project's variables and in no answer, log line or message;
- `coworker_keys` returns `KEY_` names and notes in the real SDK response shape; `coworker_key_remove`
  is owner-turn only and refuses other names;
- the skill is injected into coworker tasks, names the key tools and never offers `none` for a
  sender with its own signature.

## Plan review (GPT Astra, high, 13.12, at 9dd0cf8)

Six findings, all fixed above; author's scores (how often × how bad) with the basis:

1. Stale or unrelated dotenv imported whole: 3 × 10. The form keeps old lines of an existing file
   (`reconcileDotenv` in the secrets plugin), so a cancelled request leaks into the next one. Fixed
   with the single-use handoff.
2. Task project differs from the coworker's: 2 × 10. Assigning a task from another project is rare
   but shares a key with the wrong project. Fixed with the server-side project check.
3. Names like `BASH_ENV`, `PYTHONPATH`, `HTTPS_PROXY` passed the deny list; mixed batches half
   written: 3 × 9. Fixed with the `KEY_` prefix and checks before any write.
4. Script automations get no project variables and wake no one: 5 × 6. The recipe uses scheduled
   routines.
5. bb keeps no dates for project variables: 10 × 2. Dates dropped.
6. Senders with their own signature (Telegram among them) cannot use the generic signed routine:
   4 × 5. The recipe reads them on a schedule or stops; never `none`.

## Code review (GPT Astra, high, 13.12, at 9a4a802)

Seven findings; author's scores (how often × how bad) with the basis. This is a risk path
(secrets), so severity 8 or more is fixed whatever its frequency.

1. Prepare removed the whole `integration-keys` folder: 1 × 9. Only the agent writes there and the
   skill never names that folder, but a file lost is data lost. Fixed: the handoff path is kept in
   the database and only that exact file is removed, also after a restart.
2. A refused store (not the owner's turn, failed read, task no longer a coworker's) left the
   plaintext file and the handoff: 3 × 8. Breaks "removes that file in the same call, also when a
   check fails". Fixed: store takes the handoff first and removes the file on every refusal except
   "form not written yet", where no file exists and the handoff is put back.
3. Two overlapping stores could both use one handoff, and an old one could drop a newer prepare's
   record: 2 × 6, below the line. Fixed anyway because the change for 2 already takes the record
   atomically; a test covers both cases.
4. A setter's error text reached the answer and the log: 1 × 10. Fixed: only names and a fixed
   reason.
5. Ambiguous form encodings (a value that starts and ends with an apostrophe and holds a double
   quote; an apostrophe with a literal backslash-n): 1 × 5. Such a value is stored differently and
   the recipe's test step fails, so the owner enters it again. Deferred.
6. List and remove acted while a handoff from another project was open: breaks the written
   contract "list and remove refuse when the project changed since prepare". Fixed.
7. Missing tests for the gates and for failure outputs: breaks the plan's test list. Added: a task
   that is not a coworker's, a non-owner store with a valid file, a valid `KEY_` name in a non-owner
   remove, project-scoped writes in the fake, failure answers without the value.

### Round 2 (at 12745fd)

Findings 1, 2, 3, 4 and 6 confirmed fixed. Author's scores for the rest:

- 5 again, 2 × 8 by the reviewer: kept deferred at 1 × 5 (issue #139). The fix asked for, refusing
  every line two inputs could produce, would also refuse every value with a double quote and no
  apostrophe (`'{"type":…}'`, a one-line Google service account key), which is far more common than
  a value bounded by apostrophes. The decoder prefers the quoted reading.
- 7, outputs: the key tools write no log lines of their own; what bb logs is the thrown message,
  which the tests check through the answers (`said`), now also for a failed read (D).
- A. Plaintext left when the exact-file removal itself fails or the server stops between take and
  removal: 1 × 6. Needs a failed host removal or a restart inside one call; the file stays 0600 in
  the task's own storage, read only by the user who already holds the key in the project. Deferred,
  reported to the owner rather than in a public issue.
- B. A corrupted handoff row pointing at another file: 1 × 2. Rows are written only by prepare,
  with a path built from the task's storage and a generated name and names already checked; anyone
  able to write the plugin's database can already change every coworker's instructions. Refuted.
- C. An obsolete form submitted after a newer handoff was stored: 1 × 3. Needs a store waiting on a
  read while a whole newer prepare and store finish; the values are still ones the owner typed into
  1ma's own form. Deferred.
- D. A host read error that quotes the file reached the answer: 1 × 10, risk path. Fixed: a fixed
  message, tested with a read error that carries the value.

## Not in this plan

Keys hidden from the agent (relay); per-coworker keys; OAuth sign-ins run by 1ma itself; a
catalog; MCP for Codex coworkers; approvals of outward actions (step 3).
