# 1ma Auto Updates

A 1ma server plugin: it installs updates of provider CLIs (Codex, Claude Code and
others that bb manages) and plugin updates, only when nothing is running. It
replaces automations with an update script on each machine.

## How it works

- Every 15 minutes (`*/15 * * * *`) it checks that for 15 minutes there was no
  turn and no turn completion or failure (the `thread.active`, `thread.idle`,
  `thread.failed` events), and that nothing is running now: no task, including
  hidden and archived ones, is starting or working, and there are no background
  agents, background commands or workflows. A task list that could not be read
  counts as busy. A background command can call a provider CLI itself, so it
  also counts as work.
- It collects the work: for each connected permanent machine, the providers for
  which bb offers the `update` action (it does not install new CLIs), and the
  plugins with `updateState.outcome === "update-available"` from the last bb
  check. Plugins from the 1ma repository (`git:https://github.com/1ma-ai/1ma…`)
  are updated according to the **Update 1ma plugins** setting; all others only
  by the separate **Update plugins from other sources** setting, off by default:
  their updates arrive without a 1ma check.
- It installs updates one at a time, itself last. Before each one it opens a
  window: the `message.dispatch` hook answers `wait` to new messages (with
  `sendAt` in 30 seconds; the reason says what exactly is being installed),
  after 5 seconds it checks the tasks once more and, if something managed to
  start, closes the window and leaves this and all following updates until the
  next pass. The window is held while the installation runs, without a time
  limit of its own: bb itself interrupts a CLI installation after 15 minutes.
  After each installation the window closes, and the core immediately sends the
  held messages (`experimental_hooks.recheck`).
- A failure of one update does not stop the others; the result of the pass
  (installed, failed, postponed) is written to the plugin log.

## What the plugin cannot do

By bb design, the **Send now** button on a held message bypasses the hooks of all
plugins: this is how the user decides to send at once. The waiting reason warns
that such a message may find the CLI half installed. All other ways to start a
turn (ordinary sending, Provider Retry and its continuation after a restart,
messages between tasks) go through the hook.

## Settings

- **Update provider CLIs**: on by default.
- **Update 1ma plugins**: on by default. It is off on a Linux server where
  `scripts/release-linux.mjs` rolls out the plugins: installing from git builds
  them outside the heavy limit.
- **Update plugins from other sources**: off by default.

## Development

```sh
pnpm install            # from the repository root
pnpm --filter bb-plugin-1ma-auto-updates run typecheck
pnpm --filter bb-plugin-1ma-auto-updates run test
pnpm --filter bb-plugin-1ma-auto-updates run build   # bb plugin build → dist/
```

The logic (`auto-updates.ts`) is tested with fake dependencies, the wiring to bb
(`server.ts`) on `createFakePluginHost` from `@get-bb/plugin-sdk/testing`.

0.2.2 (02.12.2026): a conversation with an agent is called a task in the
interface and help.
