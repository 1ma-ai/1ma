import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { Controller } from "../controller/controller.mjs";
import { FakeHosting } from "./fake.mjs";
import { Hetzner } from "./hetzner.mjs";
import { install, register } from "./install.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const { TMPDIR: dir, RUNNER_TEMP, GITHUB_SHA: release, GITHUB_REF: ref } = process.env;
const artifact = join(RUNNER_TEMP, "company");
const ssh = join(dir, "operator");
const gh = execFileSync("which", ["gh"], { encoding: "utf8" }).trim();
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
symlinkSync(artifact, join(dir, release));
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", ssh, "-N", ""]);
const key = readFileSync(ssh + ".pub", "utf8")
  .split(" ")
  .slice(0, 2)
  .join(" ");
const ip = "127.0.0.1";
const fake = new FakeHosting();
const controller = new Controller({
  file: join(dir, "company.db"),

  desired: {
    release,
    serviceDigest: hash(join(artifact, "company.tgz")),
    workerDigest: hash(join(artifact, "opencode")),
    template: "v1",
    settings: {},
  },
  hosting: new Hetzner({ address: ip, key, ghDigest: hash(gh) }, fake.call.bind(fake)),
  register: (order) => register(ssh, order),
  install: (order) => install({ ssh, gh, releases: dir }, order),
});
try {
  await controller.request({
    op: "create",
    company: "lipa",
    requestId: "request-lipa",
    cents: 899,
  });
  let script = fake.calls.find((c) => c.body?.user_data).body.user_data;
  // As in WP1's smoke, test the attestation on the current PR ref only on the runner.
  assert.match(ref, /^refs\/[a-zA-Z0-9_./-]+$/);
  const installer = readFileSync("cloud/bundle/install.sh", "utf8");
  const encode = (text) => Buffer.from(text).toString("base64");
  script = script.replace(encode(installer), encode(installer.replace("refs/heads/main", ref)));
  writeFileSync(join(dir, "init"), script);
  const init = spawn("sudo", ["bash", join(dir, "init")], {
    stdio: "inherit",
  });
  assert.equal((await once(init, "close"))[0], 0);
  await controller.tick();
  assert.ok(controller.get("lipa").hostKey);
  assert.equal(controller.get("lipa").state, "active");
} finally {
  controller.close();
}
