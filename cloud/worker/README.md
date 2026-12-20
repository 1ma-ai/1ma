# Cloud worker

On a fresh company VM the 1ma server, host daemon and plugins run as the service account.
A trusted ACP launcher starts one OpenCode process per conversation under a separate worker
account. There is no route from that process to the host network.

## Bundle and provisioning

1. Use a fresh x86-64 Ubuntu 24.04 or compatible image with systemd, Python 3.11 or newer,
   `python3-seccomp`, `sudo`, `socat` with ACCEPT-FD, and unprivileged
   [bubblewrap](https://github.com/containers/bubblewrap) with user namespaces enabled for it.
   Create the dedicated non-root service account with a private home and data directory (0700).
   Keep secrets, service state and management tools outside the system binary and library trees.
2. As root, from the verified bundle, run
   `cloud/worker/install SERVICE_ACCOUNT /absolute/path/to/verified/opencode` before starting
   the service. This is a first-install step. Use a standalone executable, keep it off the
   service PATH and keep provider installations and self-updates disabled. The installer
   creates a non-login worker, private state, boot-time socket directory and one sudo rule.
   It installs `poppler-utils` if needed. Refresh the APT indexes before provisioning.
   OpenCode can run `pdftotext` inside the sandbox through its read-only system mount.
   The service must be able to run that command as the worker. Start it with its new groups.
   On [Ubuntu with restricted user namespaces](https://documentation.ubuntu.com/release-notes/24.04/)
   install AppArmor and its parser. The profile grants user namespace setup to a dedicated
   copy of bubblewrap, executable only by root and the worker group. Keep the system policy
   enabled. The installer registers an APT `DPkg::Post-Invoke` hook. When the system binary
   changes, the hook atomically replaces `/opt/1ma-worker/bwrap` with the updated executable
   (`root:1ma-worker`, mode `0750`). New launches use it immediately. Removing bubblewrap
   through APT also removes the private copy, so new launches fail until it is reinstalled.
3. Provision `/opt/1ma-worker/proxy.json` as root, group `1ma-channel`, mode 0640.
   Use the dedicated loopback proxy port, its VM-scoped key, the model alias and the token limits.
   **The worker can read this file.** The vendor credential belongs exclusively
   to the separate model proxy. Reserve this port for that proxy and have it enforce model,
   routes and spend. The file here contains a placeholder for simulation.
4. Before admitting work, with sign-in enforced, run as the service account
   `1ma plugin config provider-acp set customAgents "$(cat /opt/1ma-worker/provider.json)"`.
   This replaces the provider's custom list on this dedicated installation. Restrict company
   tasks to `acp-opencode` with the configured proxy model. Fail provisioning on an unexpected
   entry or missing launcher. Never fall back to another provider. Update the profile, provider
   and broker together via the verified bundle while work is stopped. Preserve the private
   worker state in company backups.

## Trust boundary

- The generic [ACP](https://opencode.ai/docs/acp/) override accepts only `acp`.
  It keeps host paths, inherited variables, MCP descriptors and the host tool credential
  on the trusted side. It rewrites session directories and capabilities, drops other MCP
  servers and refuses agent requests including [file callbacks](https://agentclientprotocol.com/protocol/file-system).
  The host project is service-controlled. A worker cannot plant project configuration there.
- The worker gets an empty environment rebuilt with the proxy configuration, private PID,
  mount, IPC, UTS, cgroup and network namespaces, private proc, minimal devices and temporary
  storage. Only its task's home and workspace under `/var/lib/1ma-worker` persist. Discovery
  has disposable storage. System executables and libraries are read-only. Further user
  namespaces are disabled. The syscall filter limits sockets to local Unix and IPv4.
- On every prompt, the launcher refreshes the thread's regular files under
  `/bridge/attachments` and rewrites ACP links. It takes the newest files that fit within
  20 MiB total. Names stay stable across turns and launches while the source exists and fits.
  It verifies the real path and opened file, refuses symlinks and never follows a worker
  workspace path as the service user. The worker sees only read-only copies.
- The model accepts text. The worker can extract text from a PDF with `pdftotext` in the
  sandbox. Image interpretation and OCR are outside this profile.
- Each launch gets a private read-only mount with two Unix sockets. A private loopback
  listener forwards to the configured model endpoint through one socket. The other serves
  tool discovery and calls, one request at a time. The launcher checks the parent-supplied
  MCP server's thread binding. It takes names, descriptions and schemas from that server's
  `tools/list`, keeping only `bot_read`, `bot_memory_update`, `bot_propose_email` and
  `bot_propose_webhook`. It checks the current list again before each call on the same
  MCP connection. A call contains only a name and a JSON object with fields declared by
  the tool. The entire socket request including its newline is limited to 32 KiB.
- Bots validates arguments and grants again. Proposals request approval for the supplied
  payload (including the proposed email address). Bots selects the approval chat and
  recipient and controls delivery. The worker cannot provide a command, bridge descriptor,
  thread ID or Telegram recipient. The launcher allows 40 seconds per request, including
  the 20-second Telegram request timeout. The adapter waits 45 seconds. Plugin results,
  including `isError`, pass through unchanged. There is no
  service CLI, shared attachment directory, direct Telegram access or arbitrary file bridge.
- This is a boundary against model-driven execution. The administrator, kernel, bundle,
  server and plugins remain trusted. Whole-company isolation still requires one VM per
  company. Set resource limits for worker processes in provisioning.

## Verification

`pnpm run check` runs the policy tests. Only the Cloud worker isolation job in GitHub Actions
runs the server and sandbox. It installs a checksummed 1ma release, substitutes an offline
ACP fixture for OpenCode, plants four sentinel values and requires the bypass control to
reach every protected target. With the profile active the same turn must fail all probes,
write and read back bot memory through the real tool bridge, use a fake proxy, round-trip
a workspace file and return a reply. The launcher must refuse both a listed Telegram setup
tool and an unlisted webhook proposal. The pinned release predates proposal grants, so
local policy tests use a recording MCP fixture for granted proposals. Real OpenCode compatibility
with the selected vendor, the production proxy, provisioning and rollout are separate checks.
