# 1ma Memory Gate

A 1ma plugin: a new turn of a task waits in the queue while its machine does not
have enough memory. If memory is free, the turn starts; if not, it waits. The
built-in limit on the number of tasks (`concurrency-limit`) remains the ceiling;
this plugin adds a memory condition at the same admission point (the
`message.dispatch` hook).

## Rule

For a `start-turn` turn of a task that is not working yet, on machine H, the rules
are checked in order:

1. The plugin is off, the task has no machine, or this is a `join-turn`: the turn
   goes.
2. H answered that it is not Linux: the turn goes. The host part decides this by
   the machine's platform, not by whether the files could be read. Until the first
   such answer, rule 5 applies, as for any machine without a reading.
3. H has fewer tasks than **Always allow this many tasks** (default 1): the turn
   goes without a memory check, even if there are no readings yet. The tasks
   counted are those that the server calls working (`sdk.threads.listRunning()`)
   and those that hold a share (see "Shares"). The task being checked does not count
   itself, and every task is counted once.
4. The reading collector is stopped (see "Turns without a check"): the turn goes
   at once.
5. There is no fresh reading with free memory (none at all, older than 15 seconds,
   without a single free memory figure, or with an unavailable outer budget, see
   "Outer budget"): the turn waits, and the collector reads memory at once. A
   machine counts as unreadable from the latest of these moments: 15 seconds after
   its last usable reading was taken; the first attempt to read it or the first
   question about it, if there never was a usable reading; its last reconnection.
   When H has been unreadable for 30 seconds, its turns go without a check.
   Broken memory reading does not hold tasks forever: the task number limit still
   guards the machine.
6. `free` is the smallest of `cgroup limit − cgroup working set`, the machine's
   `MemAvailable` and the free outer budget, over the values that exist. The turn
   goes when `free ≥ share × (tasks with a share + 1)` and memory pressure
   (`full avg10`) is below **Memory pressure limit**; otherwise it waits with a
   reason like `Waiting for free memory on <machine>`. The reason has no figures: a
   waiting turn is not asked again while nothing changes, and the figures on its
   card would become stale. `bb memory-gate status` shows live figures.
7. Any unexpected error is written to the log, and the turn goes: the task number
   limit still guards. If the settings or the list of working tasks cannot be
   obtained, the log gets one warning for the whole duration of the failure, shared
   with the check of held messages. The list of working tasks is awaited for no
   longer than 2 seconds by the plugin's own timer.

The plugin measures time by a monotonic clock; changing the system clock does not
make a reading stale and does not open a pass without a check.

## Shares

The memory of an admitted task does not show in readings at once, so every task on
H that the plugin admitted holds a **Memory per task** share on top of its own use.
A share belongs to the attempt to which the plugin answered "go", and remembers its
queue rows (`context.queuedMessages`; a direct send has none):

- Until the turn has started (no `thread.active`), the task holds a share and counts
  as a task on H while the server calls it working, or, if it does not, for no more
  than 2 minutes after admission. The 2 minute limit is needed only because bb
  reports nothing when an admitted turn fails during preparation.
- `message.queued` releases a share only if this is one of the rows of that same
  attempt: another plugin or the core held it, and the plugin will be asked again
  when it is retried. Any other row of the same task (another message, a delayed
  send) does not touch the share.
- From the first `thread.active`, the task holds a share for 45 seconds from the
  start of the turn, even if the list of working tasks read before the start does
  not show it.
- `thread.idle`, `thread.failed`, `thread.archived` and `thread.deleted` remove the
  task's share at once.
- A new admission of the same task replaces the record but keeps the turn start
  time.

So three tasks from the queue, rechecked in one pass, do not all see the same free
memory, and a turn of an existing task holds a share also while the core prepares
its command (attachments, machine preparation), that is, before the server calls the
task working.

## Recheck

A waiting turn is not rechecked by itself: the plugin does not set `sendAt` and
keeps no timer of its own. The bb core owns the clock and the queue, and the plugin
asks it to recheck held messages (`experimental_hooks.recheck`) when one of them
would pass now.

The plugin does not remember which messages are held in its name; each time it reads
them from bb: `sdk.threads.queue.list({ waitHolder: "plugin:<plugin id>" })`
(no longer than 2 seconds). A row that the core is sending right now is not in the
list. The plugin learns the task's machine from its hook: the hook remembers it on
every call, the record is removed when the task is archived or deleted, and after
each read of the list it remains only for tasks with held rows.

The check: read the list; if it is empty, that is all, and nothing more is asked.
Otherwise read the settings and the list of working tasks once and try the answer on
every task with a held row. If any of them would pass now, or its machine is not yet
known to the plugin (then the retry will ask the hook, and the hook will remember
it), the plugin calls `recheck` once. If the list, the settings or the working tasks
could not be obtained, the plugin also calls `recheck` (in this case the hook admits
turns) and writes one warning for the whole duration of the failure. The plugin does
not remember what happened to the retry: a row that the core skipped (the core's 1
second pause after re-queueing) or recorded later will simply be seen in the list by
the next check. A failed `recheck` call is written to the log once until the call
works again. Checks do not run in parallel: one is running, one more may wait behind
it, and after the plugin is unloaded there are no new ones.

A check starts:

- after every saved reading and at the end of every collector round (this is also
  how the 30 second boundary of rule 5 arrives: rounds end even when reads fail);
- after a settings change;
- after any task completes, fails, is archived or deleted; if the last list had
  rows, the collector reads memory at once, so that the freed memory is visible in a
  new reading;
- on `message.queued` of a row held in the plugin's name that was not in the last
  list read (for example, one recorded after slow following hooks). A row that was
  already there is a retry that returned to the queue, and it starts no new check: a
  retry does not cause the next retry;
- when the collector stops.

## Turns without a check

When a turn on H is first admitted without a check by rule 5, one warning is written
to the log. This period ends when H gets a usable reading taken after its start;
this is seen both when the hook answers for H and in the check after a collector
round, so the record about readings returning appears even if no turn asked. Each
record is made once per period. A machine that disappeared from the list drops out
of tracking without a record.

The collector is a background service of the plugin. bb does not restart a service
whose `start` has finished, and restarts a crashed one only after a pause, while the
hook keeps working. While the collector is stopped, nobody reads memory or wakes
held messages, so every checked turn goes at once (rule 4). The stop is written to
the log once and itself starts a check, so that held messages leave. Until the
collector starts for the first time, the usual rule 5 applies.
Unloading the plugin looks the same to it: bb stops services before it tells the
plugin about the unload, so every unload puts one such record in the log and runs
one check.

## How memory is read

The host part (`host.ts`) on every Linux machine reads kernel files, each no larger
than 64 KB (`/proc/self/mountinfo` no larger than 1 MB):

- the cgroup v2 group of the process: the path from the `0::` line in
  `/proc/self/cgroup`, the cgroup2 mount point and root from
  `/proc/self/mountinfo`; the group directory is the mount point plus the path
  without the mount root;
- at every level from this group up to the mount point (no more than 64 levels):
  `memory.max`, `memory.high`, `memory.current`, `memory.stat`
  (`inactive_file`);
- the machine: `/proc/meminfo` (`MemAvailable`), `/proc/pressure/memory`.

The limit of a level is the smaller of `memory.high` and `memory.max` (the literal
`max` means "no limit"), the working set is `memory.current − inactive_file`, as in
Kubernetes. A level with a finite limit and a readable `memory.current` gives the
headroom `limit − working set`; the reading takes the level with the smallest
headroom. So a limit set on an ancestor is visible also to a process in a child
group without its own limit. If there is no `mountinfo`, it is too large, the
process path lies outside the mount root, or the group files cannot be read, only
`/sys/fs/cgroup` is read.

Pressure is taken from `memory.pressure` of the level with the smallest headroom,
without it from the process's group, and without that from the machine file. A
missing or damaged file zeroes only what depends on it; a line without a final line
break counts as truncated and is not read. Without `memory.stat` the whole
`memory.current` counts as the working set. If nothing can be read on Linux, the
reading arrives without figures, and rule 5 applies, not rule 2.

The server (`server.ts`) polls every connected machine about every 5 seconds
(`bb.hosts.experimental_client`); how often in fact depends on whether the machine
list responds and on the pause after failed reads. Machines are polled
independently: at most one request per connection for each, and the request and the
machine list each have an 8 second deadline. A request that does not meet it counts
as a failure; a failed machine read is written to the log, retries become rarer (up
to once a minute), and the old reading simply ages. A reconnected machine is read at
once, its previous pause is reset, and the answer to a request made before the
reconnection is discarded. A machine that disappeared from the list loses its
reading. While the machine list itself cannot be obtained, readings age; the list is
requested at the previous pace, and the log gets one warning for the whole duration
of the failure.

## Outer budget

On some machines the container in which the machine process runs lies inside an
outer memory group shared with other tasks, and this group is not visible from
inside. Whatever starts the container can publish its budget in the file
`.1ma-host-resources/status.json` in the home directory of the machine process
user; the plugin only reads this file (no larger than 64 KB). The file holds:
`version` (1), `updated_at_unix_ms`, `parent_free_bytes`,
`check_budget_bytes`, `active_check_budget_bytes`,
`active_check_working_set_bytes`, `host_available_bytes`. Free space in the outer
budget is `min(host_available_bytes, parent_free_bytes)`: what is free now.
The unused part of the reserve of a running check is not subtracted: the reserve is
several times larger than what a check occupies, and new turns would wait for the
whole check while memory is free. If the check grows later and the outer group runs
out of memory, whoever starts the container decides. There are three outcomes:

- no file: the machine has no outer budget, and everything works as without it;
- the file is valid (a JSON object, `version` 1, all fields are non-negative
  integers, and `updated_at_unix_ms` differs from the machine clock by no more than
  5 seconds): the outer budget is part of `free` in rule 6;
- the file exists but is something else (cannot be read, too large, not JSON,
  another version, a field is missing or wrong, older or newer by 5 seconds): the
  budget is unavailable, the reading is unusable, and rule 5 applies. Such a file is
  never counted as free memory.

## Settings

Changed in the plugin settings in the app or with `bb plugin config`:

- **Wait for free memory** (`enabled`): on by default.
- **Memory per task (MB)** (`reserveMb`): 600, from 64 to 65536.
- **Memory pressure limit (%)** (`pressurePercent`): 10, from 1 to 100.
- **Always allow this many tasks** (`minRunning`): 1, from 0 to 100.

Saved values are checked when read; a value out of range is replaced by the default.

## Command

`bb memory-gate status [--json]`: for every machine, the reading, its age, the outer
budget if the machine has one (free or unavailable), how much memory a new task
needs, the pressure, the answer for a new turn now (starts / waits and why) and how
many messages on it are held in the plugin's name, and also the settings. The number
of held messages is counted from the same bb list as in the check: these are
messages, not tasks; messages on a machine that the plugin does not know yet are
counted separately. If the list cannot be obtained, the command says so instead of
zero.

In JSON: `hosts[].reading` (with `outer`, the outer budget: `absent`, `unavailable`
or `ok` with `freeBytes`), `hosts[].neededBytes`, `hosts[].heldMessages`,
`heldMessages`, `heldMessagesMachineUnknown`, `heldMessagesError` and `hiddenHosts`,
the number of machines beyond those shown. `neededBytes` is the threshold of the
memory check; when a task is admitted by **Always allow this many tasks** or the
plugin is off, it is not applied.

## What the plugin cannot do

- It works only on Linux; on macOS and Windows turns go as soon as the machine has
  answered that it is not Linux.
- A working task is never stopped.
- The **Send now** button skips this plugin's wait, but the core can still hold the
  message (for example, for a paused task).
- Memory outside the container is visible only through `MemAvailable` and the outer
  budget, if it is published.
- While a machine has been unreadable for 30 seconds, new turns on it go without a
  check; `bb memory-gate status` shows this as
  `a new task turn starts unchecked: no memory reading`.
- An admitted turn that never started holds a share for no more than 2 minutes:
  bb does not report a failure during turn preparation.
- A direct send that this plugin admitted and a following check held in the queue
  holds a share until that message is retried, but no more than 2 minutes: bb
  reports nothing that would link the new queue row to that attempt.
- `bb memory-gate status` shows no more than 50 machines and the number of the
  others.

## Development

```sh
pnpm install            # from the repository root
pnpm --filter bb-plugin-1ma-memory-gate run typecheck
pnpm --filter bb-plugin-1ma-memory-gate run test
pnpm --filter bb-plugin-1ma-memory-gate run build   # bb plugin build → dist/
```

File parsing (`memory.ts`) and the decision (`gate.ts`) are pure functions with
tests; the link with bb (`server.ts`) is checked on `createFakePluginHost` from
`@get-bb/plugin-sdk/testing`, the host part on
`experimental_createHostEntryHarness` from `@get-bb/plugin-sdk/testing/host`.
All plugin texts (settings, waiting reasons, command output and log records) are
collected in `strings.ts`.

0.1.2 (02.12.2026): a conversation with an agent is called a task in the interface
and in the help.
