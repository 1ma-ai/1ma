# Install 1ma with your agent

This page is written for Claude Code, Codex or another coding agent. If you are
a person, open your agent and paste this:

```text
Study the project https://github.com/1ma-ai/1ma and tell me in short what 1ma is and
how it can help me. Then install it: download with curl and read all of
https://raw.githubusercontent.com/1ma-ai/1ma/main/INSTALL.md
Ask me what you need to know before you install.
```

The rest of this page is for the agent. Read the file itself, not a summary of it:
a web fetch tool may leave out rules that matter.

## Rules

- Talk to the person in their language.
- If the person asked you to study the project first, read
  https://raw.githubusercontent.com/1ma-ai/1ma/main/README.md and tell them in a few sentences what 1ma is and how it can
  help them. Then go on with step 1.
- Ask the questions of step 1 in one message, recommend an answer to each, and
  wait for the reply before you install anything.
- Never ask for a password, a token or a card number. The person types those
  themselves, in the terminal or on the provider's site.
- The person buys the server. You help them choose it and never pay for anything.
- Steps marked **Person** are theirs: give the exact command or button, then wait.
- Every step ends with a check. Do not go on until it passes. If it fails twice,
  stop and show the person the error.
- Every block may run in a new shell, so run each one whole. For a server, send the
  block to `ssh USER@SERVER_IP 'bash -ls'` on standard input. If you already work on
  that server, run it there without `ssh`.
- Do not change anything this page does not name. On a server that already runs
  something else, keep its firewall, ports, users and services as they are.
- Never make port 38886 reachable from the internet. 1ma runs commands on the
  machine, so whoever reaches it controls the machine.

## 1. Ask first

1. **Where should 1ma run?** On this computer or on a server?

   |                          | This computer                      | A server                            |
   | ------------------------ | ---------------------------------- | ----------------------------------- |
   | Good for                 | trying 1ma, working at a desk      | agents that work day and night      |
   | When the computer sleeps | the agents stop                    | they keep working                   |
   | Open it from a phone     | while the computer is on           | always                              |
   | Costs                    | nothing                            | a small monthly fee to the provider |
   | Works with               | a Mac with an Apple chip, or Linux | any computer, also Windows          |

   Recommend the computer for a first try and a server for daily work. On Windows
   or a Mac with an Intel chip, recommend a server: there is no 1ma app for them
   yet.

2. **Which agents do they pay for?** 1ma works through their own Claude or ChatGPT
   subscription, or an API key. One is enough.
3. **For a server: how many tasks should run at the same time?** Suggest 3 if they
   do not know.
4. **Do they want 1ma on their phone or another computer too?** This decides step 5.

On a computer go to step 2, on a server to step 3.

## 2. On a computer

If other people have accounts on this computer, they could open 1ma too, read the person's
files and run commands. Then, before the installation, **Person:** run
`sudo touch /etc/1ma-managed-sign-in`. With this file 1ma requires sign-in from its first
start.

Check: `ls /etc/1ma-managed-sign-in` prints the name. If it does not, stop here.

### Mac with an Apple chip

Check: `uname -sm` prints `Darwin arm64`.

```sh
releases=https://github.com/1ma-ai/1ma/releases/download
version=$(curl -fsSL $releases/desktop-latest/desktop-version.json | sed -n 's/.*"version": "\(.*\)".*/\1/p' | head -1)
cd "$(mktemp -d)"
curl -fLO "$releases/desktop/v$version/1ma-$version-arm64.dmg"
curl -fsSL "$releases/desktop/v$version/SHA256SUMS" | grep "arm64.dmg$" | shasum -a 256 -c && open "1ma-$version-arm64.dmg"
```

Check: the last line ends with `OK`, and a window with 1ma opens.

**Person:** drag 1ma to Applications and open it. The app is not signed with an
Apple certificate yet, so macOS may stop the first start. Then: System Settings →
Privacy & Security → **Open Anyway**.

Check: `curl -fsS -o /dev/null http://127.0.0.1:38886 && echo OK` prints `OK`.
For a phone go to step 5, otherwise to step 6.

### Linux

Everything runs under the person's own account.

1. `node --version` must print 22.19 or newer in version 22, or 24, or 26. If it does
   not, stop: **Person** installs [Node.js 24](https://nodejs.org/en/download).
2. Run the block from [Install 1ma](#install-1ma) in step 4.
3. Keep it running:

   ```sh
   mkdir -p ~/.config/systemd/user
   cat > ~/.config/systemd/user/1ma.service <<EOF
   [Unit]
   Description=1ma

   [Service]
   Environment=PATH=$HOME/.local/bin:$HOME/1ma-server/node_modules/.bin:$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin
   ExecStart=$HOME/1ma-server/node_modules/.bin/bb-app
   Restart=always
   RestartSec=5

   [Install]
   WantedBy=default.target
   EOF
   systemctl --user daemon-reload && systemctl --user enable --now 1ma
   ```

Check, after a minute: `curl -fsS -o /dev/null http://127.0.0.1:38886 && echo OK`
prints `OK`. **Person:** open <http://localhost:38886> in the browser. If it asks for a
one-time code, `~/1ma-server/node_modules/.bin/1ma access pair` prints it. For a phone go to
step 5, otherwise to step 6.

## 3. Choose a server

1ma itself takes about 1 GB of memory, and every working agent about 0.5 GB more.
Builds and tests need the most: leave room for them.

| Tasks at the same time | Processor and memory | Contabo     | OVHcloud |
| ---------------------- | -------------------- | ----------- | -------- |
| up to 3                | 4 vCPU, 8 GB         | Cloud VPS 4 | VPS-2    |
| 4 to 7                 | 6 vCPU, 12 GB        | Cloud VPS 6 | VPS-3    |
| 8 to 12                | 8 vCPU, 24 GB        | Cloud VPS 8 | VPS-4    |

Go one size up if they build large projects. The size can be raised later.

Recommend [Contabo](https://contabo.com/en/vps/): simple and cheap, we use it
ourselves. [OVHcloud](https://www.ovhcloud.com/en/vps/) is a good second choice.
Any other provider with Ubuntu works too. Open the provider's page, confirm that
the size is still sold under this name, and tell the person today's price.

**Person:** order the server with **Ubuntu 24.04** in the region closest to them. The
IP address comes by email. The first login depends on the provider:

- **Contabo:** the user is `root`, with the password chosen in the order or sent by email.
- **OVHcloud:** the user is `ubuntu`, and the password comes through a link in the email.
  Log in once with `ssh ubuntu@SERVER_IP` and set a new password. The server then closes
  the connection: that is normal.

Below, `ADMIN` is this user: `root` or `ubuntu`.

**Person:** let this computer in. If there is no SSH key yet, press Enter at every
question. The server asks for the password one last time:

```sh
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -t ed25519
ssh-copy-id ADMIN@SERVER_IP
```

On Windows, in PowerShell:

```powershell
if (!(Test-Path ~\.ssh\id_ed25519)) { ssh-keygen -t ed25519 }
Get-Content ~\.ssh\id_ed25519.pub | ssh ADMIN@SERVER_IP "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"
```

Check, and look at what the server already has:

```sh
ssh -o BatchMode=yes ADMIN@SERVER_IP 'sudo -n true && echo ADMIN OK; nproc; free -h; ls /home; id agent; node --version; ss -ltn'
```

It prints `ADMIN OK` without asking for a password. On a new server there is no user
`agent` and no `node`. If the server has either of them, or already runs something, stop:
tell the person what you found and ask before you go on.

## 4. On the server

### Prepare it

As `ADMIN`. This installs Git, the build tools and Node.js 24, and creates a separate
user for 1ma. The agents work as this user, not as root.

```sh
sudo bash <<'EOF'
set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y git curl ca-certificates build-essential python3
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y nodejs
adduser --disabled-password --gecos "" agent
keys="$(getent passwd "${SUDO_USER:-root}" | cut -d: -f6)/.ssh/authorized_keys"
install -d -m 700 -o agent -g agent /home/agent/.ssh
install -m 600 -o agent -g agent "$keys" /home/agent/.ssh/authorized_keys
EOF
```

Check: `ssh -o BatchMode=yes agent@SERVER_IP 'node --version; git --version'`
prints `v24…` and the Git version.

### Install the agents

As `agent`. Only the ones the person named in step 1:

```sh
echo 'export PATH="$HOME/.local/bin:$HOME/1ma-server/node_modules/.bin:$PATH"' >> ~/.profile
curl -fsSL https://claude.ai/install.sh | bash                                      # Claude Code
curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=true sh   # Codex
```

Check, in a new shell: `claude --version` and `codex --version` answer.

### Install 1ma

As `agent`:

```sh
set -e
mkdir ~/1ma-server
cd ~/1ma-server
npm init -y > /dev/null
releases=https://github.com/1ma-ai/1ma/releases/download
version=$(curl -fsSL $releases/desktop-latest/server-version.json | sed -n 's/.*"version": "\(.*\)".*/\1/p')
curl -fLO "$releases/desktop/v$version/1ma-server-$version.tgz"
curl -fsSL "$releases/desktop/v$version/SHA256SUMS" | grep "1ma-server" | sha256sum -c
npm install --no-audit --no-fund "./1ma-server-$version.tgz"
```

If `mkdir` says that `~/1ma-server` already exists, stop and look at what is in it. Never
install into a folder with someone's work: ask the person first, also before you delete
what an interrupted installation left there.

With npm 12 or newer add
`--allow-scripts=better-sqlite3,node-pty,@parcel/watcher` to the last command.

Check: `sha256sum` printed `OK`, and `~/1ma-server/node_modules/.bin/bb-app --help` works.

### Keep it running

Whoever opens 1ma can read files and run commands. The file that the block creates first
makes 1ma require sign-in from its first start. As `ADMIN`:

```sh
set -e
sudo touch /etc/1ma-managed-sign-in
sudo tee /etc/systemd/system/1ma.service > /dev/null <<'EOF'
[Unit]
Description=1ma
Wants=network-online.target
After=network-online.target

[Service]
User=agent
WorkingDirectory=/home/agent
Environment=PATH=/home/agent/.local/bin:/home/agent/1ma-server/node_modules/.bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/home/agent/1ma-server/node_modules/.bin/bb-app
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload && sudo systemctl enable --now 1ma
```

Check, after a minute: `curl -fsS -o /dev/null http://127.0.0.1:38886 && echo OK`
prints `OK`, `ss -ltn | grep 38886` shows `127.0.0.1`, not `0.0.0.0`, and
`1ma access require-sign-in`, as `agent`, says it is on. If it is not, run
`sudo systemctl disable --now 1ma` and stop here.

### Sign in to the agents

**Person:** for Codex, first allow sign-in with a device code in the security settings of
ChatGPT (in a company workspace an admin allows it). Then run the lines for the agents
they use and follow the link each prints:

```sh
ssh -t agent@SERVER_IP 'bash -lc "claude auth login"'
ssh -t agent@SERVER_IP 'bash -lc "codex login --device-auth"'
```

Check: `claude auth status` and `codex login status` say they are signed in.

## 5. Open it from other devices

1ma listens only on the machine it runs on, so another device needs a private way in.

### Phone and any computer: Tailscale

[Tailscale](https://tailscale.com) joins the person's devices into one private network.
It is free for personal use.

**1ma on a server.** As `ADMIN`: `curl -fsSL https://tailscale.com/install.sh | sh`.
**Person:** run this and sign in at the link it prints:

```sh
ssh -t ADMIN@SERVER_IP 'sudo tailscale up --operator=agent'
```

**1ma on a computer.** **Person:** install Tailscale from its
[download page](https://tailscale.com/download) and sign in.

Then, for both:

1. **Person:** in Tailscale's [DNS settings](https://login.tailscale.com/admin/dns) turn
   on **MagicDNS** and **HTTPS Certificates**. The machine's name then appears in a public
   list of certificates, so it should not say anything private.
2. **Person:** install Tailscale on the phone and the other computers and sign in with the
   same account.
3. Make sure 1ma requires sign-in: Tailscale by default lets in everyone in its network.
   A server has it on since step 4. On a computer, **Person:** in Settings → Experiments
   turn on **Multiple server routes and device sign-in**, then in Settings → Devices turn
   on **Require sign-in**.

   Check: `1ma access require-sign-in`, or the switch in Settings → Devices, says it is on.
   If it is not, stop here.

4. Connect 1ma to Tailscale.
   - On a server, as `agent`: `1ma plugin install tailscale --yes`, then
     `1ma tailscale setup`.
   - On a computer, **Person:** on Linux first run `sudo tailscale set --operator=$USER`.
     Then add the Tailscale plugin in 1ma's settings and choose Settings → Tailscale →
     **Set up**.

   Check: `1ma tailscale status`, or the same settings page, shows an address like
   `https://name.something.ts.net`.

5. **Person:** open the address on the phone, add it to the home screen, open 1ma from
   there and enter a one-time code. Every device needs its own code, once. It comes from
   `1ma access pair` on a server, as `agent`, or from Settings → Devices → **Get a code** on
   a computer, and works for 10 minutes.

### One computer to a server: SSH

Nothing to install and no new account. First check on the server, as `agent`, that
`1ma access require-sign-in` says it is on: everyone with an account on that computer can
reach the opened port. **Person:** keep this running while they work, then open
<http://localhost:38886>:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:38886:127.0.0.1:38886 agent@SERVER_IP
```

If 1ma also runs on that computer, it already uses ports 38886 and 38887. Then use this and
open <http://127.0.0.1:18886>:

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:18886:127.0.0.1:38886 agent@SERVER_IP
```

If ssh stops with "cannot listen to port", another program uses that port: take another
free one, in the command and in the address. On the first visit 1ma asks for a one-time
code: `1ma access pair` on the server, as `agent`, prints it.

## 6. First task

**Person:** open 1ma, add a project (a folder with their work), choose the agent
and send a first message, for example: "Look around and tell me what is here."

Check: the agent answers. Then tell the person, in a few lines:

- the address of 1ma and how to open it;
- where it runs, and under which user;
- how to update and remove it (below).

## Later

- **Update.** 1ma finds new versions itself: Settings → Updates.
- **Add another computer.** Set up step 5 first, then Settings → Machines → **Add a
  machine**. Its agents then work from the same 1ma.
- **A new device, or 1ma asks to sign in again.** `1ma access pair` on the server, as
  `agent`, prints a new code.
- **Restart on a server.** `sudo systemctl restart 1ma`. This stops the tasks that are
  running.
- **Logs on a server.** `sudo journalctl -u 1ma -n 100`.
- **Back up.** Everything 1ma knows is in `~/.1ma`.
- **Remove.** [docs/uninstall.md](docs/uninstall.md). Ask before you delete
  `~/.1ma`: it holds all conversations and settings.
