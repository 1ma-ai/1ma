import { exerciseBackup } from "./backup-smoke.mjs";
import { exerciseUpdates } from "./update-smoke.mjs";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { fixtures, telegramRequest, clean } from "./onboarding.mjs";
import { exerciseWatch } from "./watch-smoke.mjs";
import { StorageBox } from "../controller/storage.mjs";
import { Controller } from "../controller/controller.mjs";
import { FakeHosting } from "./fake.mjs";
import { Hetzner } from "./hetzner.mjs";
import { access, execute } from "./transport.mjs";
import { install, register } from "./install.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const { TMPDIR: dir, RUNNER_TEMP, GITHUB_SHA: release, GITHUB_REF: ref } = process.env;
const artifact = join(RUNNER_TEMP, "company");
const ssh = join(dir, "operator");
const gh = execFileSync("which", ["gh"], { encoding: "utf8" }).trim();
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
symlinkSync(artifact, join(dir, release));
const next = join(RUNNER_TEMP, "next");
copyFileSync(join(artifact, "opencode"), join(next, "opencode"));
const promote = (folder) => {
  const pins = {
    release,
    serviceDigest: hash(join(folder, "company.tgz")),
    workerDigest: hash(join(folder, "opencode")),
  };
  writeFileSync(join(folder, "promotion.json"), JSON.stringify(pins));
  return pins;
};
const first = promote(artifact),
  second = promote(next);
const other = join(dir, "next");
mkdirSync(other);
symlinkSync(next, join(other, release));
const store = (pins) => (pins.serviceDigest === first.serviceDigest ? dir : other);
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", ssh, "-N", ""]);
const key = readFileSync(ssh + ".pub", "utf8")
  .split(" ")
  .slice(0, 2)
  .join(" ");
const ip = "127.0.0.1";
const fake = new FakeHosting();
const command = (args, input) =>
  execFileSync("sudo", ["bash", "cloud/provision/storage-fixture", ...args], {
    input,
    stdio: ["pipe", "ignore", "ignore"],
  });
const keyFile = join(dir, "storage-key");
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", keyFile, "-N", ""]);
execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", join(dir, "storage-host"), "-N", ""]);
fake.addAccount = (body) =>
  command(
    ["create", body.home_directory, keyFile + ".pub", join(dir, "storage-host")],
    body.password + "\n",
  );
fake.removeAccount = () => command(["delete"]);
const test = await fixtures();
const controller = new Controller({
  file: join(dir, "company.db"),
  canary: "lipa",
  apply: async (order, target, op) =>
    (await import("./install.mjs")).apply(
      { ssh, releases: store(target), current: store(order) },
      order,
      target,
      op,
    ),

  telegramRequest,
  storage: new StorageBox(
    {
      id: 42,
      keyFile,
      hostKey: readFileSync(join(dir, "storage-host.pub"), "utf8").split(" ").slice(0, 2).join(" "),
      hosting: "fixture",
    },
    fake.storage.bind(fake),
  ),
  desired: {
    zone: "setup.example",
    policy: {
      provider: "Example",
      endpoint: "https://127.0.0.1:18444/v1/chat/completions",
      model: "fixture",
      // OpenCode counts the system prompt and tool schemas before the first turn.
      context: 32768,
      input: 100,
      output: 300,
      limit: 100000000,
    },
    ...first,
    template: "v1",
    settings: { chainLetters: 17 },
  },
  hosting: new Hetzner({ address: ip, key, ghDigest: hash(gh) }, fake.call.bind(fake)),
  execute: (order, body) => execute(ssh, order, body),
  access: (order) => access(ssh, order),
  register: (order) => register(ssh, order),
  install: (order, profile) => install({ ssh, gh, releases: dir }, order, profile),
});
try {
  const start = await test.create(controller);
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
  assert.equal(
    execFileSync("systemctl", ["is-enabled", "1ma-backup.timer"], { encoding: "utf8" }).trim(),
    "enabled",
  );
  await test.onboard(controller, fake, start);
  const request = async (op) => clean(await controller.request({ company: "lipa", op }));
  const order = controller.get("lipa");
  await assert.rejects(execute(ssh, order, { op: "restart", unit: "ssh" }));
  await assert.rejects(execute(ssh, { ...order, generation: "0".repeat(32) }, { op: "status" }));
  await assert.rejects(execute(ssh, { ...order, hostKey: key }, { op: "status" }));
  const other = ssh + "-other";
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", other, "-N", ""]);
  await assert.rejects(execute(other, order, { op: "status" }));
  assert.equal((await request("status")).release, release);
  assert.equal((await request("diagnostics")).units[0].state, "active");
  const session = await request("access");
  assert.ok(session.port);
  assert.equal((await fetch("http://127.0.0.1:" + session.port + "/api/v1/threads")).status, 401);
  await exerciseWatch(controller, fake, request);
  const unit = "/etc/systemd/system/company.service";
  execFileSync("sudo", ["tee", "-a", unit], { input: "\n# drift\n" });
  const repair = await request("restore_settings");
  assert.deepEqual(repair.changed?.sort(), ["company.service"]);
  assert.deepEqual((await request("restore_settings")).changed, []);
  assert.equal(readFileSync(unit, "utf8"), readFileSync("cloud/provision/company.service", "utf8"));
  const pid = () =>
    execFileSync("systemctl", ["show", "-p", "MainPID", "--value", "company"], {
      encoding: "utf8",
    }).trim();
  assert.equal((await request("pause")).ok, true);
  const before = pid();
  assert.equal((await request("restart")).ok, true);
  assert.notEqual(before, pid());
  assert.equal((await request("resume")).ok, true);
  assert.equal((await request("diagnostics")).units[0].state, "active");
  await exerciseUpdates(controller, request, test.telegram, artifact, next, second);
  await exerciseBackup(controller, fake, request, test.telegram);
} finally {
  controller.close();
  await test.stop();
}
