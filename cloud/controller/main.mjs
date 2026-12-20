import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { validateProfile } from "./pool.mjs";
import { pins, promoted } from "../provision/install.mjs";
import { access, execute } from "../provision/transport.mjs";
import { forced } from "../provision/operations.mjs";
import { createHash } from "node:crypto";
import { StorageBox } from "./storage.mjs";
import { Controller } from "./controller.mjs";
import { api } from "./http.mjs";
import { Hetzner } from "../provision/hetzner.mjs";
import { install, register, apply } from "../provision/install.mjs";
import { cloudInit } from "../provision/init.mjs";

const read = (file) => readFileSync(file, "utf8").trim();
function hash(path) {
  const digest = createHash("sha256");
  const fd = openSync(path, "r");
  const buffer = Buffer.alloc(256 * 1024);
  try {
    for (;;) {
      const size = readSync(fd, buffer);
      if (!size) break;
      digest.update(buffer.subarray(0, size));
    }
  } finally {
    closeSync(fd);
  }
  return digest.digest("hex");
}
async function configure() {
  const { release, address, settings, template, cap, zone, policy, storage, canary } = JSON.parse(
    read("config.json"),
  );
  const gh = "/opt/1ma-control/bin/gh";
  const ssh = process.cwd() + "/operator";
  const releases = process.cwd() + "/releases";
  const key = read(ssh + ".pub")
    .split(/\s+/)
    .slice(0, 2)
    .join(" ");
  const identity = ({ generation }) => {
    if (!/^[a-f0-9]{32}$/.test(generation)) throw Error();
    return ssh + "-" + generation;
  };
  const provisioning = {
    address,
    key,
    ghDigest: hash(gh),
    hosting: read("hosting"),
    operatorKey(order) {
      const path = identity(order);
      execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", path, "-N", ""], {
        stdio: "ignore",
        timeout: 5000,
      });
      return read(path + ".pub")
        .split(/\s+/)
        .slice(0, 2)
        .join(" ");
    },
  };
  const releaseProfile = async (target) => {
    if (!storage) throw Error();
    await promoted(releases, target);
    forced({ op: "restore_settings", settings, template });
    const desired = { ...pins(target), settings, template, zone, policy };
    validateProfile(desired);
    cloudInit(provisioning, { ...desired, generation: "0".repeat(32) });
    return desired;
  };
  const controller = new Controller({
    file: "orders.db",
    cap,
    canary,
    async promote(runId) {
      if (!storage) throw Error();
      const { stdout } = await promisify(execFile)(
        import.meta.dirname + "/promote",
        [runId, releases],
        { timeout: 1800000, maxBuffer: 65536 },
      );
      return releaseProfile(JSON.parse(stdout));
    },
    apply: (order, target, op) => apply({ ssh: identity(order), releases }, order, target, op),
    hosting: new Hetzner(provisioning),
    storage:
      release || storage
        ? new StorageBox({ ...storage, hosting: provisioning.hosting })
        : undefined,
    register: (order) => register(identity(order), order),
    install: (order, profile) => install({ ssh: identity(order), gh, releases }, order, profile),
    execute: (order, body) => execute(identity(order), order, body),
    access: (order) => access(identity(order), order),
  });
  if (controller.desired) controller.desired = await releaseProfile(controller.desired);
  else if (release) {
    if (typeof release !== "string" || !/^[a-f0-9]{40}$/.test(release)) throw Error();
    const legacy = JSON.parse(read(releases + "/" + release + "/promotion.json"));
    if (legacy.release !== release) throw Error();
    controller.desired = await releaseProfile(legacy);
  }
  try {
    controller.pruneReleases(releases);
  } catch {
    console.error("Release cleanup failed");
  }
  api(read("token"), controller).listen(18442, "127.0.0.1", () => {
    const reconcile = () =>
      controller.tick().catch(() => console.error("Company reconciliation failed"));
    const watch = () => controller.watch().catch(() => console.error("Company health read failed"));
    setInterval(watch, 60000);
    void watch();
    setInterval(reconcile, 10000);
    void reconcile();
  });
}
process.umask(0o077);
configure().catch(() => {
  console.error("Check controller configuration and promoted release");
  process.exitCode = 1;
});
