Keeps one record of the work going on in your chats on two 1ma servers, so
the main bot can tell you what is running, what waits for you and which
server has not been seen.

## What it does

- Watches the chats of this server and of a second 1ma server over its API,
  once a minute and right after a local chat finishes a turn.
- Keeps a work record per chat: state, provider, project, branch.
- Tells apart "no chats" and "the server did not answer": a server that did
  not answer is shown with the time it was last seen.
- Serves the record read-only over RPC (`work.v1.list`, `work.v1.get`,
  `work.v1.waiting`) for the bot and for other views.

In projects without a remote, tasks get the claim tool once the machine finds a watched, non-excluded checkout at the project root or directly below it. Pass `checkout` relative to the task’s environment to claim a PR with that checkout’s origin and branch. Omitting it selects the environment root.

- On the control server, releases the reviewed pull requests of each release
  target: every pass takes one step of a run (prepare, verify, push, deploy,
  check). A target starts in `shadow` mode, which only prepares and verifies;
  `live` also reviews, pushes, deploys and tells each author how their PR
  ended. Each ready head gets one high-reasoning review from a model family
  that did not write the PR, one more family for each author of unknown
  family; nobody approves by hand.
- Sends no push notifications: authors are told in their tasks, and the
  owner sees the state in the **Releases** panel.
- The **Releases** panel shows each target's queue, the running step, the last
  published commit and why it waits, with stop, continue and retry buttons.
- Gives the superagent coworker's own tasks the same stop, continue and retry
  commands for its repository's target, with one agent retry per commit.
- When that target stops, starts one incident task at a time on Claude Opus,
  then GPT Astra, at high reasoning, each on the newest model its provider
  lists; review models may also be named by family. The task finds the cause, may retry the
  deploy or lift only its own stop, and closes the incident as repaired,
  retried or kept stopped. Nobody is asked; after two failed tries the stop
  is shown as unresolved.

## Settings

- **Server role**: `executor` by default, which only lets its chats claim
  pull requests; choose `control` on the one server that keeps the record.
- **Executor server URL**: the other 1ma server, empty while there is none.
- **Main coworker task**: the pinned chat that starts chats on servers and gets the question cards.
- **Superagent coworker** and **Superagent coworker's repository**: the 1ma
  Coworkers bot whose own tasks get the release commands, and the
  repository of the one release target they act on.
- **Watch servers every minute**: on by default.
