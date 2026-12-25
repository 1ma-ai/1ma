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
- You run every command yourself, also the ones on the server. The person answers
  questions, opens links and enters codes. Only the steps marked **Person** are theirs:
  give the exact link, button or command, then wait.
- When a command prints a link and waits, keep it running in the background, read the link
  from its output and give it to the person.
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
4. **Do they want 1ma on their phone or another computer too?** This decides which part of
   step 5 you need. A server always needs one of them.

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
2. If an agent they named is not here yet, run the block from
   [Install the agents](#install-the-agents) in step 4.
3. If they use Codex on Ubuntu or Debian, run the block from
   [Let Codex run commands](#let-codex-run-commands) in step 4. If `sudo` asks for a
   password, **Person** runs it.
4. Run the block from [Install 1ma](#install-1ma) in step 4.

Then keep it running:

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

Go one size up if they build large projects. The size can be raised later. 1ma runs one
task per processor at the same time, the others wait in line.

Recommend [Contabo](https://contabo.com/en/vps/): simple and cheap, we use it
ourselves. [OVHcloud](https://www.ovhcloud.com/en/vps/) is a good second choice.
Any other provider with Ubuntu works too. Open the provider's page, confirm that
the size is still sold under this name, and tell the person today's price.

Make the key that lets this computer in. It keeps a key that is already there, and prints
the public part, which is not a secret:

```sh
[ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519
cat ~/.ssh/id_ed25519.pub
```

On Windows, in PowerShell:

```powershell
if (!(Test-Path ~\.ssh\id_ed25519)) { cmd /c 'ssh-keygen -q -t ed25519 -N "" -f "%USERPROFILE%\.ssh\id_ed25519"' }
Get-Content ~\.ssh\id_ed25519.pub
```

**Person:** order the server with **Ubuntu 24.04** in the region closest to them. The
IP address comes by email. Then let this computer in, once:

- **OVHcloud:** the user is `ubuntu`. In the control panel open the VPS, choose **Reinstall
  my VPS** and Ubuntu 24.04, and paste the public key into **Your Public SSH key**. This
  erases the server, so only do it with a new one.
- **Contabo:** the user is `root`, with the password chosen in the order. Contabo does not
  send it again, so the person writes it down. They run this on their own computer, answer
  `yes` if it asks about a new host, and type the password:

  `ssh-copy-id -i ~/.ssh/id_ed25519.pub root@SERVER_IP`

  On Windows, in PowerShell:

  `Get-Content ~\.ssh\id_ed25519.pub | ssh root@SERVER_IP "mkdir -p ~/.ssh && cat >> ~/.ssh/authorized_keys"`

- **Another provider:** paste the public key where the order form or the control panel asks
  for an SSH key. If it does not, do the same as for Contabo.

This is the only time the person types a command for the server. Below, `ADMIN` is this
user: `root` or `ubuntu`.

Check, and look at what the server already has:

```sh
ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new ADMIN@SERVER_IP 'sudo -n true && echo ADMIN OK; nproc; free -h; ls /home; id agent; node --version; ss -ltn'
```

It prints `ADMIN OK` without asking for a password. If it says "Permission denied" and the key
was there before, the key may have a passphrase: **Person:** run `ssh-add ~/.ssh/id_ed25519`
once and type it. On a new server there is no user
`agent` and no `node`. If the server has either of them, or already runs something, stop:
tell the person what you found and ask before you go on.

## 4. On the server

### Prepare it

As `ADMIN`. This installs Git, the build tools and Node.js 24, and creates a separate
user for 1ma. The agents work as this user, not as root.

```sh
sudo bash <<'EOF'
set -e
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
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

As the user who runs 1ma, on a server `agent`. Only the ones the person named in step 1:

```sh
echo 'export PATH="$HOME/.local/bin:$HOME/1ma-server/node_modules/.bin:$PATH"' >> ~/.profile
curl -fsSL https://claude.ai/install.sh | bash                                      # Claude Code
curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=true sh   # Codex
```

Check: `bash -lc 'claude --version'` and `bash -lc 'codex --version'` answer.

### Let Codex run commands

Only for Codex. It runs commands in a sandbox, which Ubuntu 24.04 blocks: Codex then answers,
but its commands fail. This is the
[fix from the Codex documentation](https://developers.openai.com/codex/concepts/sandboxing).
As `ADMIN`:

```sh
sudo bash <<'EOF'
set -e
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
apt-get install -y bubblewrap
profile=bwrap-userns-restrict
restricted=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || true)
if [ "$restricted" = 1 ] && [ ! -e /etc/apparmor.d/$profile ]; then
  apt-get install -y apparmor-profiles
  install -m 644 /usr/share/apparmor/extra-profiles/$profile /etc/apparmor.d/$profile
  apparmor_parser -r /etc/apparmor.d/$profile
fi
EOF
```

Check, as the user who runs 1ma: `bash -lc 'codex sandbox -- true' && echo OK`
prints `OK`.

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
makes 1ma require sign-in from its first start. Ubuntu installs updates every day and restarts
the services they touch. The `needrestart` file leaves 1ma out, so that an update does not stop
the agents in the middle of a task. As `ADMIN`:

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
if [ -d /etc/needrestart/conf.d ]; then
  echo '$nrconf{override_rc}{qr(^1ma\.service$)} = 0;' | sudo tee /etc/needrestart/conf.d/1ma.conf > /dev/null
fi
sudo systemctl daemon-reload && sudo systemctl enable --now 1ma
```

Check, after a minute: `curl -fsS -o /dev/null http://127.0.0.1:38886 && echo OK`
prints `OK`, `ss -ltn | grep 38886` shows `127.0.0.1`, not `0.0.0.0`, and
`1ma access require-sign-in`, as `agent`, says it is on. If it is not, run
`sudo systemctl disable --now 1ma` and stop here.

The person signs in to the agents later, inside 1ma. Go to step 5: it opens 1ma on their
computer.

## 5. Open it from other devices

1ma listens only on the machine it runs on, so another device needs a private way in.

### Phone and any computer: Tailscale

[Tailscale](https://tailscale.com) joins the person's devices into one private network.
It is free for personal use.

**1ma on a server.** As `ADMIN`, run `curl -fsSL https://tailscale.com/install.sh | sh`.
Then start this in the background: it prints a link and waits.

```sh
ssh ADMIN@SERVER_IP 'sudo tailscale up --operator=agent'
```

**Person:** open the link and sign in. The command then ends by itself.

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
   there and enter a one-time code. Every device needs its own code, once, and it works for
   10 minutes. On a server you get it with `1ma access pair`, as `agent`, and give it to the
   person. On a computer it is in Settings → Devices → **Get a code**.

### One computer to a server: SSH

Nothing to install, and no account with another service. First check on the server, as
`agent`, that `1ma access require-sign-in` says it is on: everyone with an account on that
computer can reach the opened port.

The connection has to come back after a restart, when nobody has typed a passphrase yet. So
it gets its own key, and its own user on the server, who can open 1ma and do nothing else.
Make the key on the person's computer:

```sh
[ -f ~/.ssh/1ma-server ] || ssh-keygen -q -t ed25519 -N "" -C 1ma-server -f ~/.ssh/1ma-server
cat ~/.ssh/1ma-server.pub
```

On Windows, in PowerShell:

```powershell
if (!(Test-Path ~\.ssh\1ma-server)) { cmd /c 'ssh-keygen -q -t ed25519 -N "" -C 1ma-server -f "%USERPROFILE%\.ssh\1ma-server"' }
Get-Content ~\.ssh\1ma-server.pub
```

On the server, as `ADMIN`, with the printed line instead of `PUBLIC_KEY`:

```sh
sudo bash <<'EOF'
set -e
conf=/etc/ssh/sshd_config.d/tunnel-1ma.conf
if [ ! -e $conf ]; then
useradd --system --shell /usr/sbin/nologin tunnel-1ma
cat > $conf <<'CONF'
Match User tunnel-1ma
  AuthorizedKeysFile /etc/ssh/tunnel-1ma.keys
  MaxSessions 0
  AllowTcpForwarding local
  AllowStreamLocalForwarding no
  PermitOpen 127.0.0.1:38886
CONF
sshd -t || { rm $conf; userdel tunnel-1ma; exit 1; }
fi
echo 'PUBLIC_KEY' >> /etc/ssh/tunnel-1ma.keys
chmod 644 /etc/ssh/tunnel-1ma.keys
systemctl reload ssh
EOF
```

Then start this in the background on the person's computer. The address is
<http://localhost:38886>:

```sh
ssh -N -i ~/.ssh/1ma-server -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:38886:127.0.0.1:38886 tunnel-1ma@SERVER_IP
```

If 1ma also runs on that computer, it already uses ports 38886 and 38887. Then use this,
and the address <http://127.0.0.1:18886>:

```sh
ssh -N -i ~/.ssh/1ma-server -o IdentitiesOnly=yes -o ExitOnForwardFailure=yes -L 127.0.0.1:18886:127.0.0.1:38886 tunnel-1ma@SERVER_IP
```

If ssh stops with "cannot listen to port", another program uses that port: take another
free one, in the command and in the address.

This connection ends when the computer sleeps or restarts. So stop it and set up the same
command, with `-o BatchMode=yes -o ServerAliveInterval=15` added, to start at login and to
start again whenever it ends: a LaunchAgent with `KeepAlive` on a Mac, a systemd user service
with `Restart=always` and `RestartSec=5` on Linux, a Scheduled Task that also repeats every
minute on Windows. It must not give up while there is no network. Name it `1ma-server`.

Check: end the `ssh` process. Within a minute the address answers again.

Get a one-time code with `1ma access pair` on the server, as `agent`. **Person:** open the
address and enter the code. It works for 10 minutes.

## 6. First task

**Person:** open 1ma. Its first screen, **Connect a coding agent**, shows Codex and Claude
Code. Choose **Sign in** next to the one they pay for:

- **Codex:** open the link and enter the code that 1ma shows. The security settings of
  ChatGPT must allow sign-in with a device code (in a company workspace an admin allows it).
- **Claude Code:** open the link, sign in, and paste the code from the page into 1ma.

If the screen is gone, the same buttons are in Settings → Providers.

The next screens are **Projects**, **Plugins** and **Devices**. Nothing on them is required
now: all of it can be added later.

**Person:** then add a project (a folder with their work, on the machine where 1ma runs),
choose the agent and send a first message, for example: "Look around and tell me what is
here."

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
