# Company controller

Run the controller inside the same Linux environment as the owner's 1ma so they share loopback. Agents must be unprivileged, with no sudo, access to the controller account or write access to installed code and binaries. Use a dedicated hosting project with the controller as its only writer. Require a stable outbound IPv4 address, Linux x86-64, OpenSSH, OpenSSL, curl, xz, and the [WP1 host tools](../bundle/README.md). Install the [owner plugin](../../plugins/1ma-cloud/README.md) first.

## Installation

As root, check out the approved commit in a fresh root-owned directory outside agent control. From that checkout run the installer with the actual egress address, unprivileged 1ma account and absolute CLI path. The installer does not need sudo or systemd.

```sh
cloud/controller/install "$egress_ipv4" "$service_user" "$cli"
```

By default the installer downloads the official Node 24 and GitHub CLI Linux archives and checks pinned SHA256 digests before extracting the binaries into /opt/1ma-control/bin. The CLI is used for promotion and shipped to company servers to verify attestations. To supply administrator-managed standalone binaries instead, append the absolute paths to Node 24 and gh, in that order. Each binary and its parent directories must be root-owned with no symlinks or group or other writes. Node must support node:sqlite.

Enter the hosting key at the hidden prompt. Repeating the command updates and restarts the controller without rotating keys or resetting the cap. The installer waits for an authenticated list response before running the settings commands as the 1ma user. Only the loopback URL and a scoped token go to 1ma. Infrastructure credentials stay under /var/lib/1ma-control, mode 0700. Keep future DNS and backup secrets there too. Persist this directory and the installation across environment restarts.

## Startup

Have the environment's startup run `/opt/1ma-control/start` once as root at boot. It drops privileges to 1ma-control, takes an exclusive lock and supervises the controller in the foreground, restarting it five seconds after an exit. A host with systemd can use a thin unit with the same command as ExecStart. The installer starts it for the current session and logs to /opt/1ma-control/controller.log. To stop it manually, run `/opt/1ma-control/start stop` as root.

## Release

A fresh installation cannot buy until a release is promoted. Select a successful main push run and independently pin its commit and SHA256 digests of company.tgz and opencode. Run the following as the controller account with a trusted GitHub CLI session for downloading Actions artifacts.

```sh
/opt/1ma-control/cloud/controller/promote "$run" "$commit" "$service_sha256" "$worker_sha256" /var/lib/1ma-control/releases
```

Promotion checks the run and installs both subjects in disposable staging through WP1. Keep each release directory after Actions artifacts expire. It includes both subjects, the manifest, the attestation and promotion pins. Set release in the controller's private config.json to the promoted commit and stop and start the controller as above. The runtime checks the pins at startup. No agent operation can select a release or change the cap.

## Contract and recovery

POST /v1 on loopback with a bearer token. JSON contains op (list) or op and company (status, delete, restore). Create also needs requestId and cents. Status for an absent company quotes a German CX33 with IPv4, monthly net euro cents. The agent asks the owner in 1ma before purchase or deletion. The API does not authenticate that conversation. The controller enforces the cap (default 5), fresh price check, idempotency and seven-day restore window even if an agent skips the question.

SQLite retains request IDs after removal. The controller writes a reservation before the sole purchase attempt and reconciles ambiguous responses by generation label. An explicit 4xx refusal of the create POST releases the slot and permanently rejects that request ID. Check the price and get fresh approval before submitting a new ID. Unknown results, including timeouts and 5xx responses, continue to occupy a slot. If a submission never appears, an administrator must reconcile it with provider inventory before repair. Never clear a reservation on timeout or restore a stale database without checking inventory.

Off servers retain their disks, occupy a slot and [remain billable](https://docs.hetzner.com/cloud/billing/faq/). The seven days start after confirmed power-off. A restore cancels removal. The controller rechecks generation and provider ID before destruction. See [VM provisioning](../provision/README.md). Customer onboarding and backup/rollout are separate packages.

## Company operations

An active order carries the expected provider ID, address, generation, host key, template and settings. The controller checks the generation against provider inventory and compares the ID and address before each call. Only one VM operation runs per company at a time. A busy company returns `busy`, an ineligible one returns `inactive`, and an unavailable VM or unrecognized reply returns `unavailable`. Check status after an ambiguous failure before retrying a change. The original seven-day restore operation only powers a VM back on.

The [operator commands](../../plugins/1ma-cloud/README.md) use the same POST endpoint. Replace CLI hyphens with underscores for the op value. Only diagnostics accepts an optional `lines` count. Only change_responsible accepts `phone`. Never send settings, a port, a destination or a release. The v1 profile uses the built-in team assistant and the bundle's provider and update settings. The order's settings object can also specify managed 1ma-bots values for chainLetters, hourlyLetters and autoCompleteHours. Changes to config.json affect new orders.

The audit table has one row per authenticated JSON call. Its actor is the authenticated owner-plugin principal shared by CLI and tools. It cannot identify a human behind that token. Fields are actor, timestamp in milliseconds, opaque company ID, operation and outcome. A pending row after a crash means the outcome is uncertain. Invalid calls are recorded as refused without copying arbitrary input.

Keep each operator key under the controller account alongside the database. Newly provisioned VMs authorize a unique key per generation. Existing WP4-only VMs lack the new forced command and need reprovisioning before these operations work. The release itself, backups and onboarding are separate work packages.
