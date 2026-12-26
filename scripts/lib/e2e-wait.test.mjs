import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { waitFor } from "../../e2e/lib/servers.mjs";

test("a fast acknowledgement does not pay the two-second polling interval", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const calls = [];
  const ready = waitFor("the reply", 30_000, () => {
    calls.push(Date.now());
    return Date.now() >= 80 && "received";
  });
  await setImmediate();
  t.mock.timers.tick(100);
  await setImmediate();
  assert.deepEqual(calls, [0, 100]);
  assert.equal(await ready, "received");
});

test("a slow check backs off, preserves its error and stops at the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const calls = [];
  const failed = waitFor("the worker", 4_050, () => {
    calls.push(Date.now());
    if (calls.length === 2) throw new Error("offline");
    return false;
  });
  const result = assert.rejects(failed, /timed out waiting for the worker: offline/);
  for (const ms of [100, 300, 600, 1_000, 2_000, 50]) {
    await setImmediate();
    t.mock.timers.tick(ms);
  }
  await setImmediate();
  assert.deepEqual(calls, [0, 100, 400, 1_000, 2_000, 4_000, 4_050]);
  await result;
});

test("an explicit interval still controls costly probes", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const calls = [];
  const ready = waitFor(
    "the service",
    30_000,
    () => {
      calls.push(Date.now());
      return calls.length === 2;
    },
    5_000,
  );
  await setImmediate();
  t.mock.timers.tick(4_999);
  await setImmediate();
  assert.deepEqual(calls, [0]);
  t.mock.timers.tick(1);
  assert.equal(await ready, true);
  assert.deepEqual(calls, [0, 5_000]);
});
