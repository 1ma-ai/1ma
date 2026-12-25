// Runs the shell blocks of INSTALL.md and docs/uninstall.md in a temporary home,
// with the network, npm, sudo and systemd replaced by stubs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function shellBlock(file, heading) {
  const text = readFileSync(path.join(root, file), "utf8");
  const start = text.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `${file} has no "${heading}"`);
  const block = /```sh\n([\s\S]*?)```/u.exec(text.slice(start));
  assert.ok(block, `${file} has no shell block under "${heading}"`);
  return block[1];
}

const STUBS = {
  curl: `case "$*" in
  *server-version.json) echo '  "version": "1.2.3"' ;;
  *SHA256SUMS) echo "0  1ma-server-1.2.3.tgz" ;;
  *.tgz) touch 1ma-server-1.2.3.tgz ;;
  *) exit 1 ;;
esac`,
  npm: `case "$1" in
  init) echo '{}' > package.json ;;
  install)
    printf '{\\n  "dependencies": {\\n    "bb-app": "file:1ma-server-1.2.3.tgz"\\n  }\\n}\\n' > package.json
    mkdir -p node_modules/.bin && touch package-lock.json node_modules/.bin/bb-app ;;
esac`,
  sha256sum: "cat > /dev/null",
  systemctl: "exit 0",
};

function computer(stubs = STUBS) {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), "install-guide-")));
  const bin = path.join(home, "stubs");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(stubs)) {
    writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(path.join(bin, name), 0o755);
  }
  const run = (script) =>
    spawnSync("bash", ["-c", script], {
      cwd: home,
      encoding: "utf8",
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
    });
  return { home, run };
}

function install({ home, run }) {
  const before = new Set(readdirSync(home));
  const result = run(shellBlock("INSTALL.md", "### Install 1ma"));
  assert.equal(result.status, 0, result.stderr);
  const units = path.join(home, ".config/systemd/user");
  mkdirSync(units, { recursive: true });
  writeFileSync(path.join(units, "1ma.service"), "");
  return readdirSync(home).filter((name) => !before.has(name) && name !== ".config");
}

const uninstall = ({ run }) => run(shellBlock("docs/uninstall.md", "## Linux computer"));

test("the service block for a Linux computer works when copied from the raw file", () => {
  const machine = computer({ ...STUBS, systemctl: 'echo "$*" >> "$HOME/systemctl.log"' });

  const result = machine.run(shellBlock("INSTALL.md", "### Linux"));

  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const unit = readFileSync(path.join(machine.home, ".config/systemd/user/1ma.service"), "utf8");
  assert.match(unit, /^\[Unit\]\n/u);
  assert.match(unit, /\nWantedBy=default\.target\n$/u);
  assert.equal(
    readFileSync(path.join(machine.home, "systemctl.log"), "utf8"),
    "--user daemon-reload\n--user enable --now 1ma\n",
  );
});

test("no command block is indented, so it can be copied from the raw file", () => {
  for (const file of ["INSTALL.md", "docs/uninstall.md"]) {
    assert.doesNotMatch(readFileSync(path.join(root, file), "utf8"), /^[ \t]+```/mu, file);
  }
});

test("installing and removing 1ma leaves the person's checkout in ~/1ma alone", () => {
  const machine = computer();
  const checkout = path.join(machine.home, "1ma");
  mkdirSync(path.join(checkout, ".git"), { recursive: true });
  writeFileSync(path.join(checkout, "package.json"), '{"name":"theirs"}');
  writeFileSync(path.join(checkout, "unpushed.txt"), "work");

  const created = install(machine);
  uninstall(machine);

  assert.deepEqual(readdirSync(checkout).sort(), [".git", "package.json", "unpushed.txt"]);
  assert.equal(readFileSync(path.join(checkout, "package.json"), "utf8"), '{"name":"theirs"}');
  assert.equal(created.length, 1);
  assert.equal(existsSync(path.join(machine.home, created[0])), false);
});

test("removing 1ma keeps a file the person put into its folder", () => {
  const machine = computer();
  const [folder] = install(machine);
  const notes = path.join(machine.home, folder, "notes.txt");
  writeFileSync(notes, "work");

  uninstall(machine);

  assert.equal(readFileSync(notes, "utf8"), "work");
  assert.deepEqual(readdirSync(path.dirname(notes)), ["notes.txt"]);
});

const PROJECT = {
  "package.json": '{"name":"theirs"}',
  "package-lock.json": "{}",
  "node_modules/patched.js": "work",
};

function writeProject(folder) {
  mkdirSync(path.join(folder, "node_modules"), { recursive: true });
  for (const [name, text] of Object.entries(PROJECT)) writeFileSync(path.join(folder, name), text);
}

function assertProjectUntouched(folder) {
  assert.deepEqual(readdirSync(folder).sort(), [
    "node_modules",
    "package-lock.json",
    "package.json",
  ]);
  for (const [name, text] of Object.entries(PROJECT)) {
    assert.equal(readFileSync(path.join(folder, name), "utf8"), text);
  }
}

for (const linked of [false, true]) {
  test(`installing stops at a project already in the 1ma folder${linked ? ", also behind a link" : ""}`, () => {
    const machine = computer();
    const [folder] = install(computer());
    const project = path.join(machine.home, linked ? "project" : folder);
    writeProject(project);
    if (linked) symlinkSync(project, path.join(machine.home, folder));
    const before = readdirSync(machine.home);

    const result = machine.run(shellBlock("INSTALL.md", "### Install 1ma"));

    assert.notEqual(result.status, 0);
    assertProjectUntouched(project);
    assert.deepEqual(readdirSync(machine.home), before);
  });
}

// The stub sudo marks who runs a command, and only root may delete outside the agent's home.
const asAgentOnlyAtHome = (command, changedFolder) => `if [ "$RUN_AS" = agent ]; then
  case "$(cd "${changedFolder}" && pwd -P)/" in "$AGENT_HOME"/*) ;; *) echo "Permission denied" >&2; exit 1 ;; esac
fi
exec /usr/bin/${command} "$@"`;

const SERVER_STUBS = {
  ...STUBS,
  sudo: `RUN_AS=root
if [ "$1" = -u ]; then RUN_AS=$2; shift 2; fi
export RUN_AS
exec "$@"`,
  rm: asAgentOnlyAtHome("rm", "."),
  rmdir: asAgentOnlyAtHome("rmdir", '$(dirname "$1")'),
};

function server() {
  const machine = computer(SERVER_STUBS);
  const agentHome = path.join(machine.home, "agent");
  const units = path.join(machine.home, "units");
  mkdirSync(agentHome);
  mkdirSync(units);
  writeFileSync(path.join(units, "1ma.service"), "");
  const block = shellBlock("docs/uninstall.md", "## Server")
    .replaceAll("/home/agent", agentHome)
    .replaceAll("/etc/systemd/system", units)
    .replaceAll("/etc/needrestart/conf.d", units)
    .replaceAll("/etc/1ma-managed-sign-in", path.join(units, "sign-in"));
  return {
    ...machine,
    agentHome,
    uninstall: () => machine.run(`export AGENT_HOME=${agentHome}\n${block}`),
  };
}

function installOnServer(folder) {
  writeProject(folder);
  writeFileSync(
    path.join(folder, "package.json"),
    '{\n  "dependencies": {\n    "bb-app": "file:1ma-server-1.2.3.tgz"\n  }\n}\n',
  );
}

test("removing 1ma from a server deletes its folder", () => {
  const machine = server();
  installOnServer(path.join(machine.agentHome, "1ma-server"));

  writeFileSync(path.join(machine.home, "units", "1ma.conf"), "");

  const result = machine.uninstall();

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(machine.agentHome), []);
  assert.deepEqual(readdirSync(path.join(machine.home, "units")), []);
});

test("removing 1ma from a server keeps sign-in required for another 1ma there", () => {
  const machine = server();
  installOnServer(path.join(machine.agentHome, "1ma-server"));
  const signIn = path.join(machine.home, "units", "sign-in");
  writeFileSync(signIn, "");

  const result = machine.uninstall();

  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(signIn), true);
});

test("removing 1ma from a server cannot delete what the agent user may not", () => {
  const machine = server();
  const elsewhere = path.join(machine.home, "elsewhere");
  installOnServer(elsewhere);
  symlinkSync(elsewhere, path.join(machine.agentHome, "1ma-server"));
  const before = readdirSync(elsewhere);

  machine.uninstall();

  assert.deepEqual(readdirSync(elsewhere), before);
});

for (const linked of [false, true]) {
  const where = linked ? "behind a link at ~/1ma-server" : "in ~/1ma-server";

  test(`removing 1ma leaves a project ${where} alone on a computer`, () => {
    const machine = computer();
    const project = path.join(machine.home, linked ? "project" : "1ma-server");
    writeProject(project);
    if (linked) symlinkSync(project, path.join(machine.home, "1ma-server"));

    uninstall(machine);

    assertProjectUntouched(project);
  });

  test(`removing 1ma leaves a project ${where} alone on a server`, () => {
    const machine = server();
    const project = path.join(machine.agentHome, linked ? "project" : "1ma-server");
    writeProject(project);
    if (linked) symlinkSync(project, path.join(machine.agentHome, "1ma-server"));

    machine.uninstall();

    assertProjectUntouched(project);
  });
}

// Ubuntu 24.04 blocks the sandbox until the profile is loaded, bubblewrap alone is not enough.
for (const [system, restricted, shipped, expected] of [
  ["Ubuntu 24.04", "echo 1", false, ["bubblewrap", "apparmor-profiles", "loaded"]],
  ["Ubuntu with the profile in place", "echo 1", true, ["bubblewrap"]],
  ["Debian", "exit 1", false, ["bubblewrap"]],
]) {
  test(`Codex gets a working sandbox on ${system}`, () => {
    const machine = computer({
      sudo: 'exec "$@"',
      sysctl: restricted,
      "apt-get": 'for last; do :; done; echo "$last" >> "$HOME/log"',
      apparmor_parser: '[ -s "$2" ] && echo loaded >> "$HOME/log"',
    });
    const active = path.join(machine.home, "active");
    const extra = path.join(machine.home, "extra");
    for (const folder of [active, extra]) mkdirSync(folder);
    writeFileSync(path.join(extra, "bwrap-userns-restrict"), "profile");
    if (shipped) writeFileSync(path.join(active, "bwrap-userns-restrict"), "theirs");

    const result = machine.run(
      shellBlock("INSTALL.md", "### Let Codex run commands")
        .replaceAll("/etc/apparmor.d", active)
        .replaceAll("/usr/share/apparmor/extra-profiles", extra),
    );

    assert.equal(result.status, 0, result.stderr);
    const log = readFileSync(path.join(machine.home, "log"), "utf8").trim().split("\n");
    assert.deepEqual(log, expected);
  });
}

test("a system update does not restart 1ma, and installing packages restarts nothing", () => {
  const machine = computer({ ...STUBS, sudo: 'exec "$@"' });
  const etc = path.join(machine.home, "etc");
  for (const folder of ["systemd/system", "needrestart/conf.d"]) {
    mkdirSync(path.join(etc, folder), { recursive: true });
  }

  const result = machine.run(
    shellBlock("INSTALL.md", "### Keep it running").replaceAll("/etc/", `${etc}/`),
  );

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(path.join(etc, "needrestart/conf.d/1ma.conf"), "utf8"),
    "$nrconf{override_rc}{qr(^1ma\\.service$)} = 0;\n",
  );
  for (const heading of ["### Prepare it", "### Let Codex run commands"]) {
    assert.match(shellBlock("INSTALL.md", heading), /^export .*NEEDRESTART_MODE=l$/mu);
  }
});

test("the person never has to log in to the server", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  assert.doesNotMatch(text, /\bssh -t\b/u);
  assert.doesNotMatch(text, /claude auth login|codex login --/u);
});

// Without -N and -f the real ssh-keygen stops and asks for a passphrase and a file.
const SSH_KEYGEN = `key=; asks=yes
while [ $# -gt 0 ]; do
  case "$1" in -N) asks=no; shift ;; -f) key=$2; shift ;; esac
  shift
done
[ "$asks" = no ] && [ -n "$key" ] || { echo "Enter passphrase:" >&2; exit 1; }
mkdir -p "$(dirname "$key")"; echo "private $$" > "$key"; echo "ssh-ed25519 AAAA" > "$key.pub"`;

test("the agent makes the server key without questions and keeps a key that exists", () => {
  const machine = computer({ ...STUBS, "ssh-keygen": SSH_KEYGEN });
  const block = shellBlock("INSTALL.md", "## 3. Choose a server");
  const key = path.join(machine.home, ".ssh/id_ed25519");

  const first = machine.run(block);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^ssh-ed25519 /mu);
  const made = readFileSync(key, "utf8");

  const second = machine.run(block);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(key, "utf8"), made);
});

// Without -i, ssh-copy-id installs every key the person's SSH agent holds, not this one.
test("only the key made for this computer is let into the server", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  const commands = [...text.matchAll(/\bssh-copy-id\b[^`\n]*/gu)].map((match) => match[0]);
  assert.ok(commands.length > 0);
  for (const command of commands) {
    assert.match(command, /^ssh-copy-id -i ~\/\.ssh\/id_ed25519\.pub root@SERVER_IP$/u);
  }
});

test("sign-in is required before 1ma first starts where others could reach it", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  const marker = "sudo touch /etc/1ma-managed-sign-in";

  const service = shellBlock("INSTALL.md", "### Keep it running");
  assert.match(service, /^set -e\n/u);
  assert.notEqual(service.indexOf(marker), -1);
  assert.ok(service.indexOf(marker) < service.indexOf("systemctl enable --now 1ma"));

  const computerSection = text.slice(text.indexOf("\n## 2. "), text.indexOf("\n### Mac "));
  assert.ok(computerSection.includes(marker));
});

test("the SSH port is opened for the person's own computer only", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  const forwards = [...text.matchAll(/-L (\S+)/gu)].map((match) => match[1]);
  assert.ok(forwards.length > 0);
  for (const forward of forwards) assert.match(forward, /^`?127\.0\.0\.1:\d+:127\.0\.0\.1:38886/u);
});

test("SSH next to a local 1ma avoids both of its ports and stops when a port is taken", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  const section = text.slice(
    text.indexOf("\n### One computer to a server: SSH"),
    text.indexOf("\n## 6. "),
  );
  const [alone, besideLocal, ...rest] = [
    ...section.matchAll(/-L 127\.0\.0\.1:(\d+):127\.0\.0\.1:38886/gu),
  ].map((match) => match[1]);
  assert.equal(rest.length, 0);
  assert.equal(alone, "38886");
  assert.ok(besideLocal);
  assert.ok(!["38886", "38887"].includes(besideLocal));
  assert.ok(section.includes(`<http://127.0.0.1:${besideLocal}>`));

  const commands = section.split("\n").filter((line) => line.startsWith("ssh "));
  assert.equal(commands.length, 2);
  for (const command of commands) assert.match(command, / -o ExitOnForwardFailure=yes /u);
});

function connectionBlocks() {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  const section = text.slice(
    text.indexOf("\n### One computer to a server: SSH"),
    text.indexOf("\n## 6. "),
  );
  return [...section.matchAll(/```sh\n([\s\S]*?)```/gu)].map((match) => match[1]);
}

// The person's own key may have a passphrase, which nobody types after a restart.
test("the SSH connection has its own key and its own user", () => {
  const [makeKey, , ...connections] = connectionBlocks();
  const machine = computer({ ...STUBS, "ssh-keygen": SSH_KEYGEN });

  const result = machine.run(makeKey);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^ssh-ed25519 /mu);
  assert.ok(existsSync(path.join(machine.home, ".ssh/1ma-server")));

  assert.equal(connections.length, 2);
  for (const connection of connections) {
    assert.match(connection, / -i ~\/\.ssh\/1ma-server -o IdentitiesOnly=yes /u);
    assert.match(connection, / tunnel-1ma@SERVER_IP\n$/u);
  }
});

function sshServer({ accountExists = false, settingsValid = true } = {}) {
  const machine = computer({
    sudo: 'exec "$@"',
    useradd: accountExists ? "exit 9" : 'echo "useradd $*" >> "$HOME/log"',
    userdel: 'echo "userdel $*" >> "$HOME/log"',
    pkill: 'echo "pkill $*" >> "$HOME/log"; exit 1',
    sshd: settingsValid ? "exit 0" : "exit 1",
    systemctl: 'echo "systemctl $*" >> "$HOME/log"',
  });
  const etc = path.join(machine.home, "etc");
  mkdirSync(path.join(etc, "ssh/sshd_config.d"), { recursive: true });
  const logFile = path.join(machine.home, "log");
  const run = (block) => {
    writeFileSync(logFile, "");
    const { status, stderr } = machine.run(block.replaceAll("/etc/", `${etc}/`));
    return { status, stderr, log: readFileSync(logFile, "utf8").split("\n").filter(Boolean) };
  };
  return {
    settings: path.join(etc, "ssh/sshd_config.d/tunnel-1ma.conf"),
    keys: path.join(etc, "ssh/tunnel-1ma.keys"),
    connect: (key) => run(connectionBlocks()[1].replace("PUBLIC_KEY", key)),
    disconnect: () => run(shellBlock("docs/uninstall.md", "### The SSH connection")),
  };
}

const ADDED = "useradd --system --shell /usr/sbin/nologin tunnel-1ma";

// Limits on the key alone leave reverse forwarding and the user's own sockets open.
test("the user of the SSH connection can only open 1ma, from every computer", () => {
  const server = sshServer();

  const first = server.connect("ssh-ed25519 ONE");
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.log, [ADDED, "systemctl reload ssh"]);
  const [match, ...limits] = readFileSync(server.settings, "utf8").trim().split(/\n\s*/u);
  assert.equal(match, "Match User tunnel-1ma");
  assert.deepEqual(limits, [
    `AuthorizedKeysFile ${server.keys}`,
    "MaxSessions 0",
    "AllowTcpForwarding local",
    "AllowStreamLocalForwarding no",
    "PermitOpen 127.0.0.1:38886",
  ]);

  const second = server.connect("ssh-ed25519 TWO");
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(second.log, ["systemctl reload ssh"]);
  assert.equal(readFileSync(server.keys, "utf8"), "ssh-ed25519 ONE\nssh-ed25519 TWO\n");

  const removed = server.disconnect();
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(removed.log, [
    "pkill -KILL -u tunnel-1ma",
    "userdel tunnel-1ma",
    "systemctl reload ssh",
  ]);
  assert.ok(!existsSync(server.settings));
  assert.ok(!existsSync(server.keys));
});

test("a refused SSH setting is taken back before the service reads it", () => {
  const server = sshServer({ settingsValid: false });
  const result = server.connect("ssh-ed25519 ONE");
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.log, [ADDED, "userdel tunnel-1ma"]);
  assert.ok(!existsSync(server.settings));
});

test("an account tunnel-1ma that 1ma did not make is left alone", () => {
  const server = sshServer({ accountExists: true });

  const connected = server.connect("ssh-ed25519 ONE");
  assert.notEqual(connected.status, 0);
  assert.deepEqual(connected.log, []);
  assert.ok(!existsSync(server.settings));
  assert.ok(!existsSync(server.keys));

  const removed = server.disconnect();
  assert.notEqual(removed.status, 0);
  assert.deepEqual(removed.log, []);
});

// With systemd's own delay of 0.1 s the service fails for good after five tries offline.
test("the SSH connection keeps trying while there is no network", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  assert.match(text, /`Restart=always` and `RestartSec=5` on Linux/u);
});

test("on a Linux computer the agents are installed before Codex is checked", () => {
  const text = readFileSync(path.join(root, "INSTALL.md"), "utf8");
  const section = text.slice(text.indexOf("\n### Linux\n"), text.indexOf("\n## 3. "));
  const steps = ["#install-the-agents", "#let-codex-run-commands", "#install-1ma"].map((link) =>
    section.indexOf(`(${link})`),
  );
  assert.ok(steps.every((position) => position !== -1));
  assert.deepEqual(
    steps,
    steps.toSorted((a, b) => a - b),
  );
});

// The key may be the only way into another server.
test("removing 1ma never deletes an SSH key of the person", () => {
  const text = readFileSync(path.join(root, "docs/uninstall.md"), "utf8");
  const sentences = text.split(/(?<=[.:])\s+/u).filter((sentence) => sentence.includes("~/.ssh"));
  assert.deepEqual(
    sentences.filter((sentence) => !sentence.startsWith("Keep the key ")),
    [],
  );
});
