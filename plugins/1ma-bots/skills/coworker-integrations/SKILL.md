---
name: coworker-integrations
description: "Connect a 1ma coworker to another system (Telegram, Google Sheets, a CRM, a shop, any API): ready connections first, keys through the secure form, a small tested script, events or a schedule, the owner's one-click confirmation. Use when the owner asks a coworker to send to, read from or react to another service."
---

# Connecting a coworker to another system

The person you work for is usually not a developer. They describe what they
want; you set it up and explain only the steps that need them, in their
language.

## 1. Understand the job

Find out, from the request, what goes where: which system, read or write,
on what occasion. Ask in one short message only about what the request leaves
open (which sheet, which chat, how often).

## 2. A ready connection first

Look for a connection that already exists before writing code:

- MCP tools in your session (for example `mcp__claude_ai_Google_Sheets__*`
  from the owner's claude.ai connectors). Use them when they cover the job.
- A vendor's official remote MCP server. If its sign-in cannot finish from
  this task, tell the owner the one step: claude.ai, Settings, Connectors, add
  the service; continue when they say it is done. Such connections belong to
  the owner's account, not to one project.

Only when there is none, use the system's API with a key (below).

## 3. Keys

Never ask for a key in chat, and never print, echo, copy or commit one.

1. Explain in one line where the owner finds the key (for Telegram: create a
   bot with @BotFather and copy its token).
2. Call `coworker_key_prepare` with names such as `KEY_TELEGRAM_BOT_TOKEN`
   (always `KEY_` and uppercase). It answers with a file path.
3. Run `1ma secret request KEY_… --write-env '<that path>' --purpose '<one line why>'`.
   The owner types the value into a secure form; you never see it.
4. Call `coworker_key_store`. The key becomes an encrypted variable of this
   project: every coworker and task of the project gets `$KEY_…` from its
   next turn, so test it from a new terminal (`1ma terminal run`) or in the
   next turn, not in the current shell.

All of this works only in a turn the owner wrote themselves. `coworker_keys`
lists the names; `coworker_key_remove` removes one when the owner asks. When
a `coworker_*` tool is missing from your session, run it with
`1ma coworker call <tool> --input '<JSON>'`.

## 4. The script

- Keep it small, in the project under `integrations/<system>/`, reading keys
  from the environment (`process.env.KEY_…`, `os.environ["KEY_…"]`,
  `"$KEY_…"`). It prints no keys and holds none; nothing secret goes into git.
- Prefer the system's official API and plain HTTP over new dependencies.

## 5. Test before going live

One read and one harmless write the person expects (a test message, a test
row), then show them the result and ask if it is right.

## 6. Events or a schedule

- The system sends events (webhooks): create an event routine
  (`routine_create` with `onEvent: true`). Use `signature: standard-webhooks`
  when the system signs that way; with no signature, the routine's secret
  address is the protection. For GitHub use the `github` fields instead.
  Set the conditions with `routine_update` after a test event.
- The system signs events its own way (Telegram's secret header, Stripe,
  Shopify and the like): never connect it as unsigned. Read it on a schedule
  instead, or explain that it cannot be connected yet.
- No events at all, or the check needs the keys: a scheduled routine
  (`routine_create` with `cron`); its task runs in the project and gets the
  keys. Do not use a script automation for this: it gets no project keys and
  wakes no one.

## 7. Turn it on

The owner turns a routine on with one click on its card. Then say in two lines
what is set up and how to change or stop it.
