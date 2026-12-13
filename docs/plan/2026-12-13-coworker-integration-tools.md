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
  - Automations in script mode run a stored script on the server on a schedule and record an empty
    output as a silent run: cheap polling for systems without webhooks.
  - 1ma-bots already has event routines with an address on `hooks.1ma.ai` (`none` or
    `standard-webhooks`), scheduled routines and the one-click confirmation card.
- **What is missing.** A way to put a key from the form into the project's encrypted variables
  without the agent handling the value, and a written way of working that ties the pieces together.
  The agent can still print a variable it can read; isolating keys from the agent (a relay that adds
  them to calls) is much more work and stays out until a client needs it (as in OpenClaw and Hermes).

## Design

### 1. Keys

Spike A (13.12, bb-app 0.51): bb resolves a form renderer by the requesting plugin's id and the
renderer id (`Lb(e,t,n)` in the app bundle: `pluginId === t && id === n`), so 1ma-bots cannot open
the secrets plugin's form itself; the SDK gives plugins `projects.setMachineEnvironmentVariable`
and `files.read` / `files.remove` on a task's host. So the key path is two ready pieces and one
small tool, with no new screen:

1. The agent runs `1ma secret request NAME… --write-env "$BB_THREAD_STORAGE/keys.env"`: the person
   types the values into bb's own secure form; the file is 0600 in the task's storage, outside any
   project and git.
2. The agent calls `coworker_key_store({ file })` (also `1ma coworker key store <file>`). 1ma-bots
   reads the file on the task's host, stores each value as a machine environment variable of the
   coworker's project with a note naming the coworker, and removes the file in the same call, also
   when storing fails half way. The answer lists only names with added or replaced; values never
   reach the agent, a log or a message.

- Only from a coworker's task (the project is the coworker's), and only in a turn the owner wrote
  themselves (as `routine_create` and `routine_github_connect`), so an agent cannot plant variables
  other coworkers' scripts read.
- The file must be inside that task's `BB_THREAD_STORAGE`; a dotenv with anything but
  `NAME=value` lines is refused whole.
- Names: letters, digits and underscores, not starting with a digit; names bb or providers use
  (`PATH`, `HOME`, `SHELL`, `BB_*`, `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*`, `GH_*`,
  `GITHUB_*`, `NODE_*`, `npm_*`, `LD_*`, `DYLD_*`) are refused before anything is stored, so a key
  cannot change how tasks start.
- `coworker_keys()` lists the names, notes and dates of the project's variables, never values.
- Removing a key: `coworker_key_remove({ name })`, owner-written turn only.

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
3. Keys only through the secure form and `coworker_key_store`; never ask for a key in chat; never print, echo or
   write a key; scripts read `$NAME`.
4. Scripts live in the coworker's project under `integrations/<system>/`, read keys from the
   environment, print no keys and carry no keys in git.
5. Test on real data before going live: one read, one harmless write the person expects (a test row,
   a test message), and show the result.
6. Inbound: an event routine (`routine_create` with `onEvent`), with a signature when the system
   signs, and conditions after a test event. No inbound webhooks: a script automation that prints
   nothing when there is nothing new, or a scheduled routine when the check needs reasoning.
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
   `1ma machine env set --project` reached a new terminal of a task of that project at once, and is
   not in the running turn's shell (bb applies it from the next turn). B: this server's Claude Code
   tasks list the owner's claude.ai connectors (Google Sheets among them); whether a remote MCP
   sign-in can finish from a 1ma task is checked at the Google Sheets owner check, with the
   claude.ai Connectors step as the fallback.
2. One PR on `bb/coworker-integrations-direction` (this plan and the direction edits): tests first,
   `pnpm run check`, `pnpm run build`, e2e in GitHub Actions, review by GPT Astra (high: secrets),
   merge, release.
3. Owner checks above.

### Tests that must exist (each seen red)

- `coworker_key_store` refuses outside an owner-written turn, outside a coworker's task and for a
  file outside the task's storage, and stores nothing;
- reserved, malformed or duplicate names and non-dotenv lines refuse the whole file, nothing stored;
- stored values land in the coworker's project variables and in no answer, log line or message, and
  the file is gone afterwards, also when storing fails half way;
- `coworker_keys` returns names, notes and dates only; `coworker_key_remove` is owner-turn only;
- the skill is injected into coworker tasks and names the key tool.

## Not in this plan

Keys hidden from the agent (relay); per-coworker keys; OAuth sign-ins run by 1ma itself; a
catalog; MCP for Codex coworkers; approvals of outward actions (step 3).
