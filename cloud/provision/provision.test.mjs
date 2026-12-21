import assert from "node:assert/strict";
import { test } from "node:test";
import { Hetzner, PurchaseRefused } from "./hetzner.mjs";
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

function purchase(t, ...responses) {
  const fake = new FakeHosting();
  const attempts = [];
  t.mock.method(globalThis, "fetch", async (url, { method, body }) => {
    const path = url.slice("https://api.hetzner.cloud/v1".length);
    const data = body && JSON.parse(body);
    if (path === "/servers" && method === "POST") {
      attempts.push(data);
      const status = responses.shift();
      if (status) return new Response(null, { status });
    }
    return Response.json(await fake.call(path, data, method));
  });
  const hosting = new Hetzner(config);
  return { attempts, buy: async () => hosting.create(order, await hosting.prepare(order)) };
}

test("a definite refusal tries the same order once in Falkenstein", async (t) => {
  const { attempts, buy } = purchase(t, 412);
  await buy();
  assert.equal(attempts[0].location, "nbg1");
  assert.deepEqual(attempts, [attempts[0], { ...attempts[0], location: "fsn1" }]);
});

for (const [responses, locations, refused] of [
  [[422, 412], ["nbg1", "fsn1"], true],
  [[408], ["nbg1"], false],
  [[503], ["nbg1"], false],
  [[412, 503], ["nbg1", "fsn1"], false],
]) {
  test("purchase stops after " + responses.join(" then "), async (t) => {
    const { attempts, buy } = purchase(t, ...responses);
    await assert.rejects(buy(), (error) => error instanceof PurchaseRefused === refused);
    assert.deepEqual(
      attempts.map((r) => r.location),
      locations,
    );
  });
}

test("the approved German price must cover both the server and IPv4 in both locations", async () => {
  for (const component of ["server_types", "primary_ips"]) {
    const result = await new FakeHosting().call("/pricing");
    result.pricing[component][0].prices = [
      result.pricing[component][0].prices[0],
      { location: "fsn1", price_monthly: { net: "12.00" } },
    ];
    await assert.rejects(new Hetzner(config, () => result).price());
  }
});

test("cloud-init waits for dpkg and supplies pdftotext before the worker installer", () => {
  const commands = cloudInit(config, order)
    .split("\n")
    .filter((line) => line.startsWith("apt-get "));
  assert.ok(commands.some((line) => /\binstall\b.*\bpoppler-utils\b/.test(line)));
  for (const line of commands) assert.match(line, /DPkg::Lock::Timeout=[1-9]\d*/);
});
