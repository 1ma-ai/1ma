import assert from "node:assert/strict";
import { test } from "node:test";
import { Hetzner } from "./hetzner.mjs";
import { cloudInit } from "./init.mjs";
import { FakeHosting, config, desired } from "./fake.mjs";
const order = { ...desired, generation: "a".repeat(32), company: "lipa" };
test("Hetzner includes IPv4 and attaches the management firewall, SSH key and generation at creation", async () => {
  const fake = new FakeHosting();
  const { calls } = fake;
  const h = new Hetzner(config, fake.call.bind(fake));
  assert.equal(await h.price(), 899);
  await h.create(order, await h.prepare(order));
  const body = calls.at(-1).body;
  assert.deepEqual(body.ssh_keys, [1]);
  assert.deepEqual(body.firewalls, [{ firewall: 2 }]);
  assert.equal(body.labels.generation, order.generation);
  assert.deepEqual(calls.find((c) => c.path === "/firewalls" && c.body).body.rules, [
    { direction: "in", protocol: "tcp", port: "22", source_ips: ["127.0.0.1/32"] },
  ]);
  assert.equal(body.user_data, cloudInit(config, order));
  assert.doesNotMatch(body.user_data, /SENTINEL/);
  assert(Buffer.byteLength(body.user_data) < 32768);
  assert.match(body.user_data, /policy drop/);
  assert.match(body.user_data, /AllowUsers cloud-operator/);
});
test("reconciliation refuses duplicate generation labels and unexpected firewall access", async () => {
  const fake = new FakeHosting();
  const h = new Hetzner(config, fake.call.bind(fake));
  assert.equal(await h.find(order), null);
  const request = await h.prepare(order);
  const vm = await h.create(order, request);
  assert.deepEqual(await h.find(order), vm);
  fake.servers.push({ ...fake.servers[0], id: 99 });
  await assert.rejects(h.find(order));
  const drifted = new Hetzner(config, (path, ...args) =>
    path.startsWith("/firewalls")
      ? {
          firewalls: [
            {
              id: 2,
              rules: [{ ...fake.calls.find((c) => c.body?.rules).body.rules[0], port: "443" }],
            },
          ],
        }
      : fake.call(path, ...args),
  );
  await assert.rejects(drifted.prepare(order));
});
