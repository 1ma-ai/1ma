// Runs the shell blocks of INSTALL.md and docs/uninstall.md for a Linux computer
// in a temporary home, with the network, npm and systemd replaced by stubs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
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
  install) mkdir -p node_modules/.bin && touch package-lock.json node_modules/.bin/bb-app ;;
esac`,
  sha256sum: "cat > /dev/null",
  systemctl: "exit 0",
};

function computer() {
  const home = mkdtempSync(path.join(tmpdir(), "install-guide-"));
  const bin = path.join(home, "stubs");
  mkdirSync(bin);
  for (const [name, body] of Object.entries(STUBS)) {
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
