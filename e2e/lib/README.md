# Shared end-to-end library

Helpers for end-to-end suites that run real 1ma servers in GitHub Actions only.
Never start a server, a browser or these tests on your own machine.

Used by `e2e/bots`; a change here runs that suite. A helper goes here, not into
a copy inside a suite.

- `server-version.txt`: the one pinned 1ma server release the suites install;
  `e2e/bots` updates it to the package built from the commit under test.
- `install-server.mjs`: downloads that release, checks it against `SHA256SUMS`,
  installs it under `$E2E_ROOT/server-package`.
- `servers.mjs`: `Server` (start, graceful stop with SIGTERM, `crash` with
  SIGKILL to the server's whole process group, restart, `bb` CLI, HTTP API with a new
  connection per call, plugin RPC, local plugin install and config, project
  creation), `Fleet` (several servers with their own ports, data directories and
  logs, started, stopped and restarted by name), `waitFor`.
- `mac-app.mjs`: what 1ma's Mac app hands its page, for a browser that shows the
  app as a Mac window.
- `stub-acp-agent.mjs`: an ACP agent driven by commands in the message text:
  `[stub:reply text]`, `[stub:wait seconds]`, `[stub:fail text]`,
  `[stub:call tool {json}]` (calls a tool through bb's MCP bridge), `[stub:ask title]` (asks for approval and waits for the owner),
  `[stub:question message]` (asks two choice questions through an ACP
  `elicitation/create` form, the first with an "Other" text answer, and waits
  for the owner). It records
  every prompt (joined `text` and the text `parts` as sent), tool list and tool
  result as JSON lines in `$E2E_STUB_LOG`.
  `Server.registerStubAgent(log)` registers it as provider `acp-stub`; name the
  model `acp-default` explicitly.

A suite needs `E2E_ROOT` (a scratch directory) and `node e2e/lib/install-server.mjs`
with `GH_TOKEN` set before its tests start.

## Bots and Sidebar

Since 0.50.2 the 1ma server package has Bots and Sidebar built in
(`desktop/embedded-plugins.json`), and a 1ma server refuses to install a
plugin with a built-in plugin's id from a folder. So `e2e/bots` does not
install them: `bots-e2e.yml` builds the server package from the commit under
test with the steps of `desktop.yml`'s `linux-server` job (its `server` job;
`scripts/lib/workflows.test.mjs` holds the steps equal) and passes it to the
tests as `E2E_BUILT_SERVER_DIR`. The tests start the pinned release on an
empty data folder, leave a bot, its conversations and the sidebar choice
there, and update the same server to the built package, as a user's server is
updated; every test then runs on the built package. Plugins that are not built
in (the suite's `mention-observer`) are still installed from their folder.
The workflow runs for every change that goes into that package, so a bb update
or a 1ma patch is tested with the plugins as well.
