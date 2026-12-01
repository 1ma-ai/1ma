Holds new thread turns in the queue while their machine is short of memory.

## What it does

- Reads every connected machine's memory about every 5 seconds, each machine
  on its own so a slow one does not hold up the others, and at once when a
  machine connects again: the container's limit and working set when the
  machine runs in one, the machine's own available memory, the budget of the
  group around the container when the machine publishes one, and how long
  tasks recently waited for memory. How often a machine is actually read
  depends on the machine list answering and on the backoff after failed reads
  (up to once a minute).
- Finds the container's limit through the process's own group and the groups
  above it, so a limit set on a parent group counts; the group with the least
  room left is the one that applies.
- While fewer threads run or are starting on a machine than **Always allow
  this many threads** (1 by default), a new one starts without the memory
  check, even before the first reading: memory held by something else never
  stops the only thread.
- Otherwise a new thread turn starts when its machine has enough free memory
  for one more thread (600 MB by default) and memory pressure is under the
  limit (10%). If not, it waits in the queue.
- A thread it let through holds its share until its own memory shows in the
  reading, so several queued threads do not all start on the same free
  memory: until its turn starts (at most 2 minutes, or as long as bb lists it
  as starting), and for 45 seconds from the start of the turn. If the very
  messages it let through are put back in the queue by another check (for
  example the thread-count limit), the share is freed; the thread is checked
  again when they are tried again. Other messages of the same thread change
  nothing.
- Which messages it holds is read from bb's queue each time, never
  remembered. Held messages are tried again when one of them would go ahead
  now: after a reading, at the end of each sampling round, when the settings
  change, when any thread finishes, fails, is archived or deleted, and when a
  newly held message appears. A message put back after such a retry does not
  cause the next one.
- The thread-count limit stays as it is; this adds memory on top of it.

## Budget of the group around the container

On some machines the container the machine process runs in sits inside an
outer memory group shared with other jobs, which cannot be seen from inside.
Whatever runs the container may publish that group's budget in
`.1ma-host-resources/status.json` in the home directory of the machine
process's user; the plugin only reads it. Free outer memory is
`min(host_available_bytes, parent_free_bytes)`: what is free now. The unused
part of a running check's reserve is not held back, because the reserve is
several times what a check uses and new turns would wait through every check
with memory to spare; if a check grows later and the outer group runs short,
whatever runs the container decides. Three outcomes:

- no file: the machine has no outer budget and nothing changes;
- a valid file (JSON object, `version` 1, every field a non-negative whole
  number, written no more than 5 seconds before or after the machine's
  clock): the outer free memory joins the smallest of the free figures;
- a file that exists but is anything else: the budget is unavailable, the
  reading is not usable, and the ordinary rule for a machine without a
  reading applies. It is never taken for free memory.

## Limits

- Works on Linux only. A machine that is not Linux lets every turn through
  once its first answer says so; before that the ordinary no-reading rule
  applies. `bb memory-gate status` says so.
- A running thread is never stopped, and a reply to a running turn never
  waits.
- **Send now** skips this plugin's wait, but bb's core can still hold the
  message (for example in a paused thread).
- Memory used outside the container is seen only through the machine's
  available memory and the outer budget, when one is published.
- A machine counts as unreadable from the latest of: 15 seconds after its
  last usable reading, the first time it was read or asked about if it never
  gave a usable reading, and its last reconnect. Once it has been unreadable
  for 30 seconds, new turns there go ahead unchecked. The log says so once
  when this starts, and once when the next usable reading arrives;
  `bb memory-gate status` shows it.
- If the plugin's memory sampler has stopped (bb does not restart a finished
  background service, and restarts a crashed one only after a pause), every
  checked turn goes ahead at once and held messages are tried again; the log
  says so once per stop. bb stops the sampler before it tells the plugin it is
  unloading, so every unload writes this line once as well.
- bb does not report a turn that fails while it is being prepared, so a
  thread that was let through but never starts stops holding its share after
  2 minutes.
- An inline send this plugin let through and a later check then held keeps
  its share until that message is tried again, at most 2 minutes: bb reports
  nothing that ties the new queued message to the attempt.
- `bb memory-gate status` counts held messages (not threads) per machine, and
  says so when the held list cannot be had. Its "needed" figure is the
  threshold of the memory check; it does not apply when a thread goes ahead
  under **Always allow this many threads** or the gate is off. It lists at
  most 50 machines and counts the rest.

## Settings

- **Wait for free memory**, on by default.
- **Memory per thread (MB)**, 600 by default.
- **Memory pressure limit (%)**, 10 by default.
- **Always allow this many threads**, 1 by default.

## What it reads and changes

It reads memory files of the Linux kernel and the outer budget file on each
machine, the machine list, the list of running threads and the messages bb
holds for this plugin, and follows bb's thread and queue events. It changes
nothing; it only answers whether a new turn may start now, and asks bb to try
held messages again.
