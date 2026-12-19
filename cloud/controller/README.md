# Company controller

The controller runs under its own Linux system account on the owner's server. Agents must have no sudo, access to that account, or write access to installed code, system units or binaries. Run the installer from a trusted checkout outside agent control. The hosting project must be dedicated to this controller. It is the only writer. Require a stable outbound IPv4 address, Linux x86-64, Node 24, OpenSSH, OpenSSL, systemd, jq, a current standalone GitHub CLI and the [WP1 prerequisites](../bundle/README.md). Install the [owner plugin](../../plugins/1ma-cloud/README.md) first.

## Installation

As the owner, from a trusted terminal, run the following with the actual egress address, unprivileged 1ma account and its absolute CLI path. Two optional trailing arguments override the admin-controlled Node and gh binaries in /usr/bin.

```sh
sudo cloud/controller/install "$egress_ipv4" "$service_user" "$cli"
```

Enter the hosting key at the hidden prompt. Repeating the command updates the service without rotating keys or resetting the cap. The installer runs the settings commands as the owner. Only the loopback URL and a scoped token go to 1ma. Infrastructure credentials stay under /var/lib/1ma-control, mode 0700. Keep future DNS and backup secrets in that same private directory. No customer data or real credentials are used by tests.

## Release

A fresh installation cannot buy until a release is promoted. Select a successful main push run and independently pin its commit and SHA256 digests of company.tgz and opencode. Run the following as the controller account with a trusted GitHub CLI session for downloading Actions artifacts.

```sh
/opt/1ma-control/cloud/controller/promote "$run" "$commit" "$service_sha256" "$worker_sha256" /var/lib/1ma-control/releases
```

Promotion checks the run and installs both subjects in disposable staging through WP1. Keep each release directory after Actions artifacts expire. It includes both subjects, the manifest, the attestation and promotion pins. Set release in the controller's private config.json to the promoted commit and restart 1ma-control. The runtime checks the pins at startup. No agent operation can select a release or change the cap.

## Contract and recovery

POST /v1 on loopback with a bearer token. JSON contains op (list) or op and company (status, delete, restore). Create also needs requestId and cents. Status for an absent company quotes a German CX33 with IPv4, monthly net euro cents. The agent asks the owner in 1ma before purchase or deletion. The API does not authenticate that conversation. The controller enforces the cap (default 5), fresh price check, idempotency and seven-day restore window even if an agent skips the question.

SQLite retains request IDs after removal. The controller writes a reservation before the sole purchase attempt and reconciles ambiguous responses by generation label. Unknown results continue to occupy a slot. If a submission never appears, an administrator must reconcile it with provider inventory before repair. Never clear a reservation on timeout or restore a stale database without checking inventory.

Off servers retain their disks, occupy a slot and [remain billable](https://docs.hetzner.com/cloud/billing/faq/). The seven days start after confirmed power-off. A restore cancels removal. The controller rechecks generation and provider ID before destruction. See [VM provisioning](../provision/README.md). Fleet actions, customer onboarding and backup/rollout are later packages.
