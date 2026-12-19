import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { Links } from "../links.mjs";
const now = 1800000000;
const token = "fixture-bot";
const key = "fixture-vendor-never-disclose";
export function signed(id, seconds = now) {
  const fields = { auth_date: String(seconds), query_id: "test", user: JSON.stringify({ id }) };
  const secret = createHmac("sha256", "WebAppData").update(token).digest();
  const hash = createHmac("sha256", secret)
    .update(
      Object.entries(fields)
        .map(([k, v]) => k + "=" + v)
        .join("\n"),
    )
    .digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}
function fixture() {
  let time = now;
  const events = [];
  const links = new Links(token, () => time);
  const path = links.issue(42, "en");
  const submit = (data = signed(42), testKey = async () => true) =>
    links.submit(path, data, key, {
      verify: async (k) => {
        events.push("check");
        assert.equal(k, key);
        return testKey();
      },
      save: (k) => {
        assert.equal(k, key);
        events.push("save");
      },
    });
  return {
    events,
    links,
    path,
    submit,
    advance: () => {
      time += 1800;
    },
  };
}
test("only the intended Telegram user can open or save within the signed time and link lifetime", async () => {
  const { events, links, path, submit, advance } = fixture();
  assert.ok(links.authorized(path, signed(42)));
  assert.ok(!links.authorized(path + "x", signed(42)));
  await Promise.all(
    [
      signed(43),
      signed(42, now - 1801),
      signed(42, now + 1),
      signed(43).replace("43%7D", "42%7D"),
      signed(42) + "&user=bad",
    ].map(async (bad) => {
      assert.ok(!links.authorized(path, bad));
      assert.equal(await submit(bad), "denied");
    }),
  );
  advance();
  assert.equal(await submit(signed(42, now + 1800)), "denied");
  assert.ok(!links.active(path));
  assert.deepEqual(events, []);
});
test("only a successful probe consumes the link, exactly once even with two simultaneous posts", async () => {
  const { submit, events, links, path } = fixture();
  assert.equal(await submit(undefined, async () => false), "failed");
  assert.deepEqual(events, ["check"]);
  const first = submit();
  assert.equal(await submit(), "denied");
  assert.equal(await first, "saved");
  assert.equal(await submit(), "denied");
  assert.ok(!links.active(path));
  assert.deepEqual(events, ["check", "check", "save"]);
});
test("a late probe cannot install a key", async () => {
  const { submit, advance, events } = fixture();
  assert.equal(
    await submit(undefined, async () => {
      advance();
      return true;
    }),
    "denied",
  );
  assert.deepEqual(events, ["check"]);
});
