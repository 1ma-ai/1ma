# Uninstall 1ma

Your project folders are not touched. Conversations and settings stay until you delete
them in the last step.

## Mac

1. If you installed the command line tool, open Settings → General and choose **Remove**
   next to it.
2. Quit 1ma and drag it from Applications to the Trash.

If the app is already gone, delete the links `1ma` and `bb` that point into `~/.1ma/bin`.
They are in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` or `~/bin`.

## Server

For an installation made with [INSTALL.md](../INSTALL.md). If you use Tailscale, first run
`1ma tailscale teardown` as the user `agent`. Then, as an administrator:

```sh
sudo systemctl disable --now 1ma
sudo rm /etc/systemd/system/1ma.service
sudo systemctl daemon-reload
sudo rm -r /home/agent/1ma
```

## Linux computer

```sh
systemctl --user disable --now 1ma
rm ~/.config/systemd/user/1ma.service
systemctl --user daemon-reload
rm -r ~/1ma
```

## Your data

`~/.1ma` holds your conversations, settings, plugins and the working copies 1ma created.
On a server it is `/home/agent/.1ma`. Push any work you want to keep, then delete the
folder. This cannot be undone.
