# Company VM

The controller uses the [Hetzner Cloud API](https://docs.hetzner.cloud/reference/cloud) in a dedicated project. The server request attaches a firewall allowing SSH only from the controller and injects its public key. Cloud-init adds a matching nftables policy, disables other SSH access and creates the operator, staging and service accounts. Only public keys, identifiers, executable setup code and verification pins go into user data. The controller checks the provider address and generation, connects over SSH and requires the forced registration command to return the same generation. It pins the first matching host key for the installation. Initial enrollment trusts network routing to the provider address. No inbound port opens on the owner host.

The forced command reads a fixed stream with four-byte big-endian lengths. It checks the public digest of the trusted GitHub CLI before use. The installer runs as an unprivileged staging account. Provisioning seals and rechecks the payload, installs [WP2](../worker/README.md) including its APT hook, runs [WP3](../proxy/README.md) with the reserved Telegram token, opaque setup hostname and per-order model policy over the private SSH stream and bootstraps [WP1](../bundle/README.md) in a private loopback namespace. WP1 applies and checks provider-acp customAgents via SDK. Only the verified normal start unlocks the launcher.

The Ubuntu 24.04 unit delegates memory and pids controllers. The server lives in its own subgroup. The launcher moves into the sibling workers group before starting the bridge or worker. The aggregate cap is 4 GiB, no swap and 256 tasks. A group OOM kills the worker group. The server continues. A missing limit or readiness marker prevents launch.

Only the GitHub Actions VM job applies cloud-init on a disposable runner. It substitutes the current CI ref for the main ref inside the test copy of the installer and uses a fake provider. It checks enrollment, pinned SSH, the installed unit, firewall, users and listening sockets. It lowers the worker cap for a bounded synthetic memory hog inside WP2 and checks the kernel OOM counter, unchanged server PID and HTTP health.

## Operations after installation

Cloud-init installs a restricted command per generation with a dedicated public key. SSH forwarding, shell and PTY access remain disabled. The controller sends a bounded JSON object on stdin. The VM validates it independently and uses fixed command arguments. The SDK runs as cloud-service. Only the system manager and inspection of system files need privilege. Health reads at most 8193 bytes from the atomic WP10 status file and returns unknown when absent, oversized or invalid. Diagnostics request unit and priority fields from the journal and emit only a fixed vocabulary.

The settings repair compares the company, proxy, setup and health unit files with the sealed copies and reloads systemd on change. Running processes pick up unit changes on the next restart. It restarts the health timer on drift and enables it if stopped or disabled. The operator can restart company.service separately. The package import preserves local edits and never silently downgrades a newer or unrelated package. The v1 profile expects a single company bot.

Access binds an ephemeral port to controller loopback for five minutes. Each connection uses pinned SSH and a fixed byte relay to company loopback. The VM checks readiness and anonymous access rejection before connecting. The controller checks for HTTP 401 through the relay before reporting the port. No session credentials are supplied. A new session for the same company, power-off or expiry closes existing connections.

## Enrollment

The forced connect operation takes a phone, creates the local team project and imports the team assistant with the installed OpenCode provider. The privileged helper reads the bot token from the installed proxy configuration and supplies it to the service on stdin. The service uses the Bots operator form and returns only a username and pairing code. Enrollment reads refresh pending codes after service restarts. Only the local trusted provisioner reads the connected Telegram user and language to issue a private link via the proxy socket. Neither field crosses SSH.

The Actions simulation uses a local certificate, fake Telegram and model, and a recording Hetzner adapter. It checks the full path to a staff reply in under fifteen minutes. Public DNS delegation, certificate issuance and real provider latency require gate B.

## Backup and recovery

Bootstrap initializes [encrypted company storage](../backup/README.md) before enabling the nightly timer. Only the private SSH stream contains the credentials. The backup and recovery commands use extended deadlines. The VM job also verifies isolation between SFTP directories, recovery from deliberate data loss, expiry of an already-used card, the health timer and the Telegram hold through resume.
