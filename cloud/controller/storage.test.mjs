import assert from "node:assert/strict";
import { test } from "node:test";
import { Controller } from "./controller.mjs";
import { Hetzner } from "../provision/hetzner.mjs";
import { config, desired, FakeHosting, seed } from "../provision/fake.mjs";

async function setup(t) {
  const { StorageBox } = await import("./storage.mjs");
  const fake = new FakeHosting();
  const removed = [];
  const box = new StorageBox(
    { id: 42, hostKey: config.key, hosting: config.hosting },
    fake.storage.bind(fake),
    async (server, folder) => removed.push({ server, folder }),
  );
  const profiles = [];
  const controller = new Controller({
    file: ":memory:",
    desired,
    storage: box,
    hosting: new Hetzner(config, fake.call.bind(fake)),
    register: async () => config.key,
    install: async (_, p) => profiles.push(p),
    execute: async (_, body) =>
      body.op === "connect"
        ? { pairCode: "pair 123456", username: "team_bot" }
        : { release: desired.release, health: "unknown" },
  });
  t.after(() => controller.close());
  seed(controller);
  const request = (op, company = "lipa") =>
    controller.request({
      company,
      op,
      ...(op === "create"
        ? { requestId: "req-000-" + company, cents: 899, phone: "+10000000000" }
        : {}),
    });
  return { controller, fake, profiles, request, removed };
}

test("credentials survive in private orders, never in hosting data, status, audit, logs or alerts", async (t) => {
  const { controller: c, fake, profiles, request } = await setup(t);
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  await request("create");
  await request("create", "second");
  await c.tick();
  assert.equal(fake.accounts.size, 2);
  const [first, second] = profiles.map((p) => p.backup);
  assert.notEqual(first.password, second.password);
  assert.notEqual(first.resticPassword, second.resticPassword);
  assert.equal(first.hostKey, config.key);
  assert.equal(first.password, c.get("lipa").backup.password);
  assert.equal(first.resticPassword, c.get("lipa").backup.resticPassword);
  await c.watch();
  const visible = [await request("status"), await c.request({ op: "list" }), fake.calls];
  c.execute = () => {
    throw Error(JSON.stringify(first));
  };
  for (let i = 0; i < 3; i++) await c.watch();
  const alerts = await c.request({ op: "alerts", after: 0 });
  assert.deepEqual(alerts.alerts.map((a) => a.company).sort(), ["lipa", "second"]);
  await request("delete");
  await c.tick();
  c.now = () => Date.now() + 8 * 86400000;
  fake.storageFailure = JSON.stringify(first);
  await c.tick();
  assert.equal(c.get("lipa").state, "removing");
  assert.ok(logs.length);
  const text = JSON.stringify([
    ...visible,
    alerts,
    logs,
    c.db.prepare("select * from audit").all(),
  ]);
  for (const key of ["password", "resticPassword", "username", "server"]) {
    assert.ok(first[key]);
    assert.ok(!text.includes(first[key]));
  }
});

test("power restore keeps the repository, final removal checks its generation and removes only its own directory", async (t) => {
  const { controller: c, fake, request, removed } = await setup(t);
  await request("create");
  await c.tick();
  const name = "company-" + c.get("lipa").generation;
  const [account] = fake.accounts.values();
  assert.equal(account.home_directory, name);
  await request("delete");
  await c.tick();
  await request("restore");
  await c.tick();
  assert.equal(fake.accounts.size, 1);
  assert.deepEqual(removed, []);
  await request("delete");
  await c.tick();
  c.now = () => Date.now() + 8 * 86400000;
  account.home_directory = "unrelated";
  t.mock.method(console, "error", () => {});
  await c.tick();
  assert.equal(fake.accounts.size, 1);
  assert.deepEqual(removed, []);
  account.home_directory = name;
  await c.tick();
  await c.tick();
  assert.equal(fake.accounts.size, 0);
  assert.equal(removed.length, 1);
  assert.equal(removed[0].folder, name);
  assert.equal(c.get("lipa").state, "deleted");
  assert.equal(c.get("lipa").backup, undefined);
});
