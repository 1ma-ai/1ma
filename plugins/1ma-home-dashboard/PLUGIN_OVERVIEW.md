A compact task board under the composer on 1ma's home screen.

## What it does

- Three lanes: **Needs you** (waiting for you: an agent's question, an error,
  a failed queue), **Running** (running or working in the background), **Done**
  (marked done in Focus Board).
- A project's home page shows only that project's tasks; the main home page
  shows all of them.
- Clicking a card opens the task.

## How it works

It reads the live task list through the SDK (`experimental_useSidebarThreads`)
and the "done" marks through Focus Board's `done_list` RPC. It has no database
or browser storage of its own. It rereads the marks every 20 seconds, because
Focus Board's realtime event reaches only Focus Board itself. Focus Board must
be turned on on the same 1ma server.
