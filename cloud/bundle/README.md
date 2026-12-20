# Company server for Linux x86-64

CI builds the same server tarball as Desktop, installs it once on Ubuntu 24.04 with Node 24 and packages the resulting runtime. No npm install runs on the target. Use Ubuntu 24.04 or a compatible Debian host (glibc 2.39 or newer), with Bash, GNU coreutils, tar, gzip, diffutils, git, iproute2, util-linux and a trusted GitHub CLI supporting `gh attestation verify --source-digest`. The host needs current Sigstore trust roots. The controller must pin the source commit **and both SHA256 digests** independently from a green, promoted main run.

Use a trusted checkout of this installer. Fetch the four files of the `company-linux-x64` Actions artifact into one directory. Use a non-login service account with a private home and a separate trusted non-root staging account for the worker payload. Run each command as its respective account with an absolute, new destination in a private directory.

```sh
bash cloud/bundle/install.sh service "$artifact" "$release" "$commit" "$server_sha256"
bash cloud/bundle/install.sh worker "$artifact" "$worker_release" "$commit" "$opencode_sha256"
```

The service archive includes its manifest. The external copy must match byte for byte. The executable for OpenCode 2.6.4 is a second subject of the same attestation. Its digest is `opencodeSha256` in the verified manifest. Only the worker gets that binary. For staging, set XDG_CONFIG_HOME to the worker release’s config directory. The CLI updater reads the global opencode/opencode.json there. In production WP2 mounts the binary read-only and sets OPENCODE_DISABLE_AUTOUPDATE=1 in its private environment. WP4 owns accounts, immutable release directories, firewall and supervision.

## First start

Seal and verify the release directories under provisioner control before any privileged step. Run the bundled cloud/worker/install with the service account name and the verified worker executable as described by WP2. It creates the separate worker account and places the launcher at the absolute path specified by cloud/worker/provider.json before bootstrap. The build picks up this file from the same commit when present. Its single custom agent must replace id opencode. A build before WP2 lands cannot start a real company. The CI fixture under fixture/ is only used in the test process and never shipped.

Bootstrap **once** inside a fresh private network namespace with only loopback up. The first server starts with bb defaults until the local SDK applies policy. Only the bootstrap and its children may share this namespace. Run the following as the host provisioner with the service UID, GID and an empty private home. The node process itself runs unprivileged.

```sh
unshare --net -- bash -ec '
  ip link set lo up
  exec setpriv --reuid="$1" --regid="$2" --clear-groups env -i HOME="$3" PATH=/usr/bin:/bin \
    "$4/bin/node" "$4/service.mjs" bootstrap "$3"
' setup "$uid" "$gid" "$home" "$release"
```

For normal starts run the following as the service user. Wait for `Company policy verified start` before admitting work or opening any tunnel. Keep the worker fenced until then. A failure exits the launcher. Restore a known good snapshot on failed upgrades.

```sh
env -i HOME="$home" PATH=/usr/bin:/bin "$release/bin/node" "$release/service.mjs" start "$home"
```

The server uses the public bb-app SDK to configure serverRoutes before requireSignIn, no machine URL or LAN listener, no plugin or provider updates, and no optional network plugins. Patch 0014 excludes Connect, which supplies public port shares. The launcher forces the bundled runtime and disables in-app updates. Only the ACP provider is enabled. Idle provider sessions have a five-minute timeout. Each start checks the switches, anonymous REST and WebSocket requests and each plugin HTTP endpoint in policy.mjs. Only static brand files and the web manifest return public content. Hooks and the Slack handler refuse requests without a matching capability. Other HTTP plugins are disabled or absent. Review the expanded route list on each upstream or plugin change. Counting registration sites alone cannot detect changes inside a loop.

The CI smoke runs only in GitHub Actions. It verifies an intentionally corrupted archive and a changed manifest are refused, installs a clean copy, checks startup and restart, pairs a synthetic owner and requires the expected coworker reply through fake Telegram. The simulated ACP agent runs alongside the inert WP2 fixture.

When the worker package is present, CI also installs the signed worker payload and the pinned executable with the WP2 installer. A separate service account must receive ACP version 1 and a session ID from the installed launcher. This check stops before sending a prompt. WP2 tests isolation and WP3 covers a full model turn.
