import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

// A stand-in for ufw that keeps its rules in a file and notes every moment
// the firewall is off.
const FAKE_UFW = `#!/bin/bash
s="$UFW_STATE"
echo "$*" >> "$s/calls"
case "$1" in
  --force) case "$2" in enable) echo on > "$s/enabled" ;; reset) : > "$s/rules"; echo off > "$s/enabled"; echo off >> "$s/gaps" ;; esac ;;
  disable) echo off > "$s/enabled"; echo off >> "$s/gaps" ;;
  default) ;;
  show) [ -e "$s/show-fails" ] && { echo "ERROR: cannot read rules" >&2; exit 1; }; echo "Added user rules (see 'ufw status' for running firewall):"; sed 's/^/ufw /' "$s/rules" ;;
  delete) shift; grep -vxF -- "$*" "$s/rules" > "$s/next" || true; mv "$s/next" "$s/rules" ;;
  allow|deny|limit|reject) grep -qxF -- "$*" "$s/rules" || echo "$*" >> "$s/rules" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;

function run(rules, { showFails = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ufw-"));
  writeFileSync(join(dir, "ufw"), FAKE_UFW, { mode: 0o700 });
  writeFileSync(join(dir, "rules"), rules.map((rule) => `${rule}\n`).join(""));
  writeFileSync(join(dir, "enabled"), "on\n");
  writeFileSync(join(dir, "gaps"), "");
  if (showFails) writeFileSync(join(dir, "show-fails"), "");
  let failed = false;
  try {
    execFileSync(
      "bash",
      ["-c", 'source "$1"; firewall', "test", join(import.meta.dirname, "firewall.sh")],
      {
        env: { PATH: `${dir}:${process.env.PATH}`, UFW_STATE: dir },
        stdio: "pipe",
      },
    );
  } catch {
    failed = true;
  }
  const read = (name) => readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean);
  return { failed, rules: read("rules"), enabled: read("enabled"), gaps: read("gaps") };
}

const ALLOWED = ["allow 22/tcp", "allow 443/tcp", "allow 7000/tcp"];

it("removes rules from before one by one and never turns the firewall off", () => {
  const after = run(["allow 22/tcp", "allow 80/tcp", "allow 5432", "deny 9000/udp"]);
  expect(after.rules.toSorted()).toEqual(ALLOWED.toSorted());
  expect(after.gaps).toEqual([]);
  expect(after.enabled).toEqual(["on"]);
  expect(after.failed).toBe(false);
});

it("leaves an already correct firewall as it is", () => {
  const after = run(ALLOWED);
  expect(after.rules).toEqual(ALLOWED);
  expect(after.gaps).toEqual([]);
});

it("fails, with the firewall still on, when it cannot read the rules it would check", () => {
  const after = run(["allow 22/tcp", "allow 80/tcp"], { showFails: true });
  expect(after.failed).toBe(true);
  expect(after.enabled).toEqual(["on"]);
  expect(after.gaps).toEqual([]);
});
