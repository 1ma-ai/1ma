import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
  let desired;
  if (release) {
    if (!/^[a-f0-9]{40}$/.test(release)) throw Error();
    const dir = releases + "/" + release + "/";
    const promotion = JSON.parse(read(dir + "promotion.json"));
    if (
      promotion.release !== release ||
      hash(dir + "company.tgz") !== promotion.serviceDigest ||
      hash(dir + "opencode") !== promotion.workerDigest
    )
      throw Error();
    forced({ op: "restore_settings", settings, template });
    desired = { ...promotion, settings, template, zone, policy };
    cloudInit(provisioning, { ...desired, generation: "0".repeat(32) });
  }
  const controller = new Controller({
    file: "orders.db",
    cap,
    canary,
    desired,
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
