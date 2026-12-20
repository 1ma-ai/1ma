import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { Controller, operation } from "./controller.mjs";
import { Hetzner } from "../provision/hetzner.mjs";
import { FakeHosting, config, desired, seed } from "../provision/fake.mjs";

const day = 86400000;
function setup(t, cap) {
  const fake = new FakeHosting();
  t.mock.method(globalThis, "fetch", async (url, { method, body }) => {
    const path = url.slice("https://api.hetzner.cloud/v1".length);
    if (path === "/servers" && method === "POST" && fake.refusal)
      return Response.json({ error: "HOSTING_SENTINEL" }, { status: fake.refusal });
    return Response.json(await fake.call(path, body && JSON.parse(body), method));
  });
  let now = 100;
  const options = {
    file: join(tmpdir(), randomUUID()),
    now: () => now,
    desired,
    cap,
    hosting: new Hetzner(config),
    register: async () => config.key,
    install: async () => {},
    execute: async (_, input) =>
      input.op === "connect"
        ? { pairCode: "pair 123456", username: "team_bot" }
        : { release: desired.release },
  };
  let controller = new Controller(options);
  seed(controller);
  t.after(() => controller.close());
  const request = (op, company = "lipa") => controller.request({ op, company });
  const create = (company = "lipa", requestId = "request-" + company, cents = 899) =>
    controller.request({ op: "create", company, requestId, cents, phone: "+10000000000" });
  return {
    request,
    create,
    fake,
    list: () => controller.request({ op: "list" }),
    advance: (ms) => (now += ms),
    tick: () => controller.tick(),
    restart() {
      controller.close();
      controller = new Controller(options);
    },
    purchases: () => fake.calls.filter((c) => c.path === "/servers" && c.method === "POST").length,
  };
}
test("a create needs the same quoted monthly price and size", async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.request("status"), {
    company: "lipa",
    state: "absent",
    freeTokens: 6,
    size: "CX33",
    cents: 899,
  });
  s.fake.cents = 900;
  assert.equal((await s.create()).reason, "price_changed");
  assert.equal(s.purchases(), 0);
});
test("five server cap counts powered-off VMs and concurrent reservations", async (t) => {
  const s = setup(t);
  for (const id of ["one", "two", "three", "four"]) await s.create(id);
  await s.tick();
  await s.request("delete", "one");
  const results = await Promise.all([s.create("five"), s.create("six")]);
  assert.equal(s.purchases(), 5);
  assert.equal(results.filter((r) => r.reason === "cap").length, 1);
  assert.equal((await s.create("seven")).reason, "cap");
  assert.equal(s.purchases(), 5);
});
test("server cap includes unmanaged provider servers", async (t) => {
  const s = setup(t, 1);
  s.fake.servers.push({ id: 42, labels: {} });
  assert.equal((await s.create()).reason, "cap");
  assert.equal(s.purchases(), 0);
});
test("a lost response, delayed label and restart never buy twice", async (t) => {
  const s = setup(t, 1);
  s.fake.loseResponse = true;
  assert.equal((await s.create()).state, "buying");
  s.fake.visible = false;
  s.restart();
  await s.create();
  await s.create("lipa", "request-other");
  assert.equal((await s.create("another")).reason, "cap");
  s.fake.visible = true;
  await s.tick();
  await s.tick();
  assert.equal((await s.request("status")).state, "active");
  assert.equal(s.purchases(), 1);
  assert.equal(s.fake.servers.length, 1);
});
test("delete shuts down for seven days, restore cancels removal, old requests never repurchase", async (t) => {
  const s = setup(t);
  await s.create();
  await s.tick();
  assert.equal((await s.request("status")).state, "active");
  await s.request("delete");
  await s.tick();
  assert.equal(s.fake.servers[0].status, "off");
  s.advance(7 * day - 1);
  await s.tick();
  assert.equal(s.fake.servers.length, 1);
  await s.request("restore");
  await s.tick();
  s.advance(day);
  await s.tick();
  assert.equal(s.fake.servers[0].status, "running");
  await s.request("delete");
  await s.tick();
  s.restart();
  s.advance(7 * day - 1);
  await s.tick();
  assert.equal(s.fake.servers.length, 1);
  s.advance(1);
  await s.tick();
  assert.equal(s.fake.servers.length, 0);
  await s.create();
  assert.equal(s.purchases(), 1);
  await s.create("other", "request-lipa");
  assert.equal(s.purchases(), 1);
});
test("a missing or changed generation cannot destroy a replacement", async (t) => {
  const s = setup(t);
  await s.create();
  await s.tick();
  await s.request("delete");
  await s.tick();
  s.fake.servers[0].labels.generation = "different";
  s.advance(8 * day);
  await s.tick();
  assert.equal(s.fake.servers.length, 1);
});
test("only typed requests and redacted results", async (t) => {
  const s = setup(t);
  for (const body of [
    null,
    {},
    [],
    { op: "approve" },
    { op: "list", company: "lipa" },
    { op: "create", company: "../bad" },
    { op: "create", company: "lipa" },
    { op: "create", company: "lipa", requestId: "abcdefgh", cents: 899, release: "x" },
    { op: "delete", company: "lipa", immediate: true },
    { op: "cap", cap: 20 },
  ])
    assert.throws(() => operation(body));
  assert.doesNotMatch(JSON.stringify(await s.create()), /SENTINEL|hostKey|release|generation/);
});
test("a restore while shutdown is pending survives the delayed power-off", async (t) => {
  const s = setup(t);
  await s.create();
  await s.tick();
  // Simulate the provider accepting poweroff before the new status is visible.
  await s.request("delete");
  const vm = s.fake.servers[0];
  vm.status = "running";
  await s.request("restore");
  vm.status = "off";
  await s.tick();
  await s.tick();
  assert.equal(vm.status, "running");
  assert.equal((await s.request("status")).state, "active");
});
test("a transient provider refusal at removal is reconciled after restart", async (t) => {
  const s = setup(t);
  await s.create();
  await s.tick();
  await s.request("delete");
  await s.tick();
  s.advance(7 * day);
  s.fake.refuseDeletion = true;
  await s.tick();
  assert.equal(s.fake.servers.length, 1);
  s.fake.refuseDeletion = false;
  s.restart();
  await s.tick();
  await s.tick();
  assert.equal(s.fake.servers.length, 0);
});

test("a 422 releases the reservation and only a fresh request can purchase", async (t) => {
  const s = setup(t, 1);
  s.fake.refusal = 422;
  const refused = await s.create();
  assert.equal(refused.state, "rejected");
  assert.equal(refused.reason, "provider_refused");
  assert.deepEqual(await s.list(), { companies: [], freeTokens: 6 });
  s.restart();
  s.fake.refusal = undefined;
  assert.deepEqual(await s.create(), refused);
  assert.equal((await s.create("lipa", "request-new")).state, "installing");
  await s.create("lipa", "request-new");
  assert.deepEqual(await s.create(), refused);
  assert.equal(s.purchases(), 1);
  assert.equal(s.fake.servers.length, 1);
});
test("a 503 still holds the reservation until the generation is found", async (t) => {
  const s = setup(t, 1);
  s.fake.refusal = 503;
  assert.equal((await s.create()).state, "buying");
  s.restart();
  s.fake.refusal = undefined;
  await s.tick();
  assert.equal((await s.create("lipa", "request-new")).state, "buying");
  assert.equal((await s.create("other")).reason, "cap");
  assert.equal(s.purchases(), 0);
});
