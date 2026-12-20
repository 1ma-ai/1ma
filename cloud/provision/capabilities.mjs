import { readFileSync, lstatSync } from "node:fs";
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

// Only installed by the disposable Actions fixture. Classify each transition
// before running the real reader. Never print child process output.
const original = child.execFileSync;
function capabilities(phase) {
  const values = Object.fromEntries(
    readFileSync("/proc/self/status", "utf8")
      .split("\n")
      .map((line) => line.split(/:\s+/)),
  );
  const caps = (name) => {
    const mask = BigInt("0x" + values[name]);
    return { setuid: Boolean(mask & 128n), setgid: Boolean(mask & 64n) };
  };
  console.log(
    "DropTrace",
    phase,
    JSON.stringify({
      uid: process.getuid(),
      gid: process.getgid(),
      CapEff: caps("CapEff"),
      CapPrm: caps("CapPrm"),
      CapBnd: caps("CapBnd"),
      NoNewPrivs: Number(values.NoNewPrivs),
      Seccomp: Number(values.Seccomp),
    }),
  );
}

function diagnose() {
  const { uid, gid } = lstatSync("/var/lib/1ma");
  const opts = {
    encoding: "utf8",
    stdio: ["ignore", "ignore", "pipe"],
    timeout: 2000,
    maxBuffer: 65536,
    env: { PATH: "/usr/bin:/bin" },
  };
  const old = child.spawnSync(
    "/usr/bin/setpriv",
    ["--reuid=cloud-service", "--regid=cloud-service", "--clear-groups", "/usr/bin/true"],
    opts,
  );
  const step = [
    "keep process capabilities",
    "reactivate capabilities",
    "activate capabilities",
    "setresuid",
    "setresgid",
    "setgroups",
  ].find((tag) => old.stderr?.includes(tag));
  console.log("DropTrace setpriv", old.status === 0 ? "ok" : (step ?? "other"));
  const direct = child.spawnSync(
    "/usr/bin/python3",
    [
      "-I",
      "-c",
      `
import os
for code, drop in enumerate([lambda: os.setgroups([]), lambda: os.setgid(${gid}), lambda: os.setuid(${uid})], 1):
    try:
        drop()
    except OSError:
        os._exit(code + 10)
`,
    ],
    opts,
  );
  console.log(
    "DropTrace direct",
    { 0: "ok", 11: "setgroups", 12: "setgid", 13: "setuid" }[direct.status] ?? "other",
  );
}
capabilities("initial");
if (import.meta.main) {
  diagnose();
} else {
  child.execFileSync = (file, args, options) => {
    if (file !== process.execPath) return original(file, args, options);
    capabilities("spawn");
    diagnose();
    try {
      const result = original(file, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
      console.log("DropTrace native ok");
      return result;
    } catch (error) {
      const step = ["EPERM", "EACCES", "ETIMEDOUT"].includes(error.code)
        ? error.code
        : error.stderr?.includes("Unexpected reader privileges")
          ? "identity"
          : error.stderr?.includes("Unsafe service home")
            ? "home"
            : "other";
      console.log("DropTrace native", step);
      throw error;
    }
  };
  syncBuiltinESMExports();
}
