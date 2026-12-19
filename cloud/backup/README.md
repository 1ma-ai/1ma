# Company VM backups

These files are for WP11 provisioning. Nothing here installs a timer, initializes storage or starts services. Use Ubuntu 24.04 with Python 3.12 and the distribution restic package. Install this directory as root under `/opt/1ma-backup`, preserving the executable and the `restore` link. The service and timer belong in the system unit directory.

Give each company a separate initialized [restic repository](https://restic.readthedocs.io/en/v0.16.4/030_preparing_a_new_repo.html), password and storage access. Keep recovery access separately on the controller. Write `/etc/1ma-backup.env` as a regular root-owned file with mode 0600. Use one literal `NAME=value` per line without shell quotes or expansion. Set `RESTIC_REPOSITORY` and `RESTIC_PASSWORD`. For S3 include the backend's AWS variables. For SFTP use root's noninteractive SSH configuration with a pinned host key and dedicated identity. The scripts pass credentials only to restic and discard its diagnostics.

## Nightly copy

Run `backup` as root. The systemd timer schedules it daily. The two paths in `paths.json` cover the service home (including the server database, plugin data and attachments) and proxy state (including the vendor key and usage ledger). Keep both trees private to their trusted services. Release files, worker payloads, caches, temporary writes, sockets and SQLite sidecars stay out. Provisioning supplies software, machine identity, worker credentials and managed configuration including the matching proxy policy and bot token on a replacement VM.

Each [SQLite online backup](https://sqlite.org/backup.html) captures a consistent database while the service runs. Different databases and ordinary files can reflect different instants. A matched pre-update snapshot still needs the controller to quiesce writers. Allow local disk space for a full private staging copy.

The snapshot records the VM hostname. [Retention](https://restic.readthedocs.io/en/v0.16.4/060_forget.html) groups by the nightly tag so changing staging paths and replacing a VM do not reset the 14-day policy. Only a successful copy and prune replace `/var/lib/1ma-backup/last-success` with Unix seconds. A nonzero exit emits a fixed code.

## Fresh VM recovery

Fence the old VM. Provision the same release, accounts and managed configuration. Keep `company.service` and `1ma-proxy.service` stopped and the timer disabled throughout recovery. Run `restore latest /` as root, or supply an unambiguous snapshot ID prefix and an existing target root. Use a fresh target with absent or empty data directories on the same filesystem as its backup state directory.

Recovery resolves the full snapshot ID before fetching, verifies the restored contents in private staging and checks the services again before publishing the two directories. The target's `/var/lib/1ma-backup/restored-from` contains JSON fields `snapshot` and `time` (Unix seconds). If recovery fails, keep services stopped and inspect the target before retrying. Publication is atomic per directory only.

A [failed upload](https://manpages.ubuntu.com/manpages/noble/man1/restic-backup.1.html) can leave a partial snapshot. Recovery checks the staged entry count as well as running restic verification. If the newest copy is incomplete, select an earlier successful snapshot explicitly.

WP11 owns reconciliation of work since the snapshot, staff confirmation, the hold on outward actions and service startup. Do not start a restored bot directly.
