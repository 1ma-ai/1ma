# Company VM backups

The verified company bundle installs these scripts under `/opt/1ma-backup` on Ubuntu 24.04 with the distribution restic package. The [controller](../controller/README.md) creates a separate Storage Box sub-account per generation, stores both random passwords in its private database and sends the profile through pinned SSH stdin. The installer writes `/etc/1ma-backup.env` and the host pin in `/etc/1ma-backup.hosts` as root, mode 0600. It initializes a [restic SFTP repository](https://restic.readthedocs.io/en/v0.16.4/030_preparing_a_new_repo.html#sftp) relative to that account's home. SSH asks the private helper for the password. Diagnostics and command arguments carry no passwords.

## Nightly copy

Run `backup` as root. The systemd timer schedules it daily. The three paths in `paths.json` cover the service home (including the server database, plugin data and attachments), private worker homes and workspaces, and proxy state (including the vendor key and usage ledger). Keep all three trees private to their trusted services. Release files, worker payloads, top-level caches, temporary writes, sockets and SQLite sidecars stay out. Provisioning supplies software, machine identity, worker credentials and managed configuration including the matching proxy policy and bot token on a replacement VM.

Each [SQLite online backup](https://sqlite.org/backup.html) captures a consistent database while the service runs. Different databases and ordinary files can reflect different instants. A matched pre-update snapshot still needs the controller to quiesce writers. Allow local disk space for a full private staging copy.

The snapshot records the VM hostname. [Retention](https://restic.readthedocs.io/en/v0.16.4/060_forget.html) groups by the nightly tag so changing staging paths and replacing a VM do not reset the 14-day policy. Only a successful copy and prune replace `/var/lib/1ma-backup/last-success` with Unix seconds. A nonzero exit emits a fixed code.

## Recovery on the current VM

Use the [owner operations](../../plugins/1ma-cloud/README.md). `recover-data` runs under systemd with the same exclusive lock as nightly copies. The recovery stops the health timer and any running probe, blocks automatic service starts across reboots, stops the server and proxy and moves current trees into `/var/lib/1ma-backup/previous`. Allow room for the old and restored trees together. After verification the recovery sets the Bots intake gate and expires pending outward cards in one offline transaction before allowing any service start. Only healthy service starts release the saved trees. The health timer starts again even on failure.

Recovery and rollback keep the current proxy usage database and its SQLite journal when present. This retains spend recorded since the snapshot. Other databases and the vendor key return to their copy time.

A failure before publication puts the complete live trees back and restarts the services. The command still reports failure. Retry with a verified snapshot. If an update candidate failed and its fallback restore also failed, its potentially migrated trees stay private in `previous`. When the roots are empty, retry with `recover-data` on the old release. After a successful retry the saved candidate remains for inspection and blocks further replacements until an administrator archives it.

A partial publication stays blocked. Keep services stopped and preserve the private saved trees. An administrator must inspect the failure and move the partial restore to separate private storage before retrying. Never start the restored bot by hand. Recheck access and external actions with the owner before resuming.

## Offline restore primitive

Fence the old VM. Provision the same release, accounts and managed configuration. Keep `company.service` and `1ma-proxy.service` stopped and the timer disabled throughout recovery. Run `restore latest /` as root, or supply an unambiguous snapshot ID prefix and an existing target root. Use a fresh target with absent or empty data directories on the same filesystem as its backup state directory.

Recovery resolves the full snapshot ID before fetching, verifies the restored contents in private staging and checks the services again before publishing the three directories. The target's `/var/lib/1ma-backup/restored-from` contains JSON fields `snapshot` and `time` (Unix seconds). If recovery fails, keep services stopped and inspect the target before retrying. Publication is atomic per directory only.

A [failed upload](https://manpages.ubuntu.com/manpages/noble/man1/restic-backup.1.html) can leave a partial snapshot. Recovery checks the staged entry count as well as running restic verification. If the newest copy is incomplete, select an earlier successful snapshot explicitly.
