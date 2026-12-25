# Uninstall 1ma

Your project folders are not touched. Conversations and settings stay until you delete
them in the last step.

## First: the Tailscale address

Only if you opened 1ma to your phone or other computers through Tailscale. The address
stays on after 1ma is gone, and would lead to whatever uses the same port next. While 1ma
still runs, choose Settings → Tailscale → **Remove**, or run `1ma tailscale teardown` on a
server as the user `agent`.

If 1ma is already gone, find the address that leads to port 38886 in
`tailscale serve status`. `tailscale serve --https=443 off` turns it off: instead of 443, use
the port from the address if it has one. Leave the other addresses alone.

## Mac

1. If you installed the command line tool, open Settings → General and choose **Remove**
   next to it.
2. Quit 1ma and drag it from Applications to the Trash.

If the app is already gone, delete the links `1ma` and `bb` that point into `~/.1ma/bin`.
They are in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` or `~/bin`.

## Server

For an installation made with [INSTALL.md](../INSTALL.md). As an administrator:

```sh
sudo systemctl disable --now 1ma
sudo rm /etc/systemd/system/1ma.service
sudo rm -f /etc/needrestart/conf.d/1ma.conf
sudo systemctl daemon-reload
sudo -u agent sh <<'EOF'
cd /home/agent/1ma-server || exit 1
grep -q file:1ma-server- package.json || { echo "Not a 1ma installation, nothing deleted"; exit 1; }
rm -rf node_modules package.json package-lock.json 1ma-server-*.tgz
cd .. && rmdir 1ma-server
EOF
```

The folder is deleted as `agent`, not as root, so nothing that belongs to someone else can be
deleted with it.

If `rmdir` says that the folder is not empty, look at what is left in it first.

### The SSH connection

If you opened 1ma through SSH, first remove `1ma-server` on your own computer: the LaunchAgent
on a Mac, the systemd user service on Linux or the Scheduled Task on Windows that keeps the
connection. Then remove its user from the server with the block below, as an administrator.
Keep the key `~/.ssh/1ma-server`: it no longer opens this server, but another one may use it.

```sh
sudo bash <<'EOF'
set -e
conf=/etc/ssh/sshd_config.d/tunnel-1ma.conf
[ -e $conf ] || { echo "Not a 1ma connection, nothing deleted"; exit 1; }
rm -f /etc/ssh/tunnel-1ma.keys
while pkill -KILL -u tunnel-1ma; do sleep 1; done
userdel tunnel-1ma
rm $conf
systemctl reload ssh
EOF
```

## Linux computer

```sh
systemctl --user disable --now 1ma
rm ~/.config/systemd/user/1ma.service
systemctl --user daemon-reload
sh <<'EOF'
cd ~/1ma-server || exit 1
grep -q file:1ma-server- package.json || { echo "Not a 1ma installation, nothing deleted"; exit 1; }
rm -rf node_modules package.json package-lock.json 1ma-server-*.tgz
cd .. && rmdir 1ma-server
EOF
```

If `rmdir` says that the folder is not empty, look at what is left in it first.

## The sign-in file

`/etc/1ma-managed-sign-in` makes every 1ma on this machine require sign-in, also one under
another account. Without the file, that 1ma could open to anyone who can reach it. Delete the
file only if you are sure that no other 1ma is left here: `sudo rm /etc/1ma-managed-sign-in`.
If you are not sure, leave it: it does nothing else.

## Your data

`~/.1ma` holds your conversations, settings, plugins and the working copies 1ma created.
On a server it is `/home/agent/.1ma`. Push any work you want to keep, then delete the
folder, on a server as the user `agent`. This cannot be undone.
