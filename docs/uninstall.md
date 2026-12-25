# Uninstall 1ma

Your project folders are not touched. Conversations and settings stay until you delete
them in the last step.

## First: the Tailscale address

Only if you opened 1ma to your phone or other computers through Tailscale. The address
stays on after 1ma is gone, and would lead to whatever uses the same port next. While 1ma
still runs, choose Settings → Tailscale → **Remove**, or run `1ma tailscale teardown` on a
server as the user `agent`.

If 1ma is already gone, `tailscale serve status` shows the address, and
`tailscale serve --https=443 off` turns it off. Use the port from the address if it has one.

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
sudo systemctl daemon-reload
sudo -u agent sh -c 'cd /home/agent/1ma-server && rm -rf node_modules package.json package-lock.json 1ma-server-*.tgz'
sudo -u agent rmdir /home/agent/1ma-server
```

The last two lines run as `agent`, not as root, so they cannot delete anything that belongs
to someone else.

If `rmdir` says that the folder is not empty, look at what is left in it first.

## Linux computer

```sh
systemctl --user disable --now 1ma
rm ~/.config/systemd/user/1ma.service
systemctl --user daemon-reload
cd ~/1ma-server && rm -rf node_modules package.json package-lock.json 1ma-server-*.tgz
cd ~ && rmdir ~/1ma-server
```

If `rmdir` says that the folder is not empty, look at what is left in it first.

## Your data

`~/.1ma` holds your conversations, settings, plugins and the working copies 1ma created.
On a server it is `/home/agent/.1ma`. Push any work you want to keep, then delete the
folder, on a server as the user `agent`. This cannot be undone.
