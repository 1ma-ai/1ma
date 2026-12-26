import assert from "node:assert/strict";
import { test } from "node:test";
import { fakeSlack } from "../../e2e/bots/slack.mjs";

test("a message just after access is granted is dated after the grant in the same second", (t) => {
  const grant = 1_800_000_000_412;
  t.mock.timers.enable({ apis: ["Date"], now: grant - 100 });
  const slack = fakeSlack();
  assert.ok(Number(slack.timestamp()) * 1_000 < grant);
  t.mock.timers.tick(200);
  const sent = slack.timestamp();
  assert.ok(Number(sent) * 1_000 > grant);
  assert.equal(sent, "1800000000.512000");
});

test("two Slack messages sent within one millisecond have distinct timestamps", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_999 });
  const slack = fakeSlack();
  const first = slack.timestamp();
  const second = slack.timestamp();
  assert.ok(Number(second) > Number(first));
  t.mock.timers.tick(1);
  assert.equal(slack.timestamp(), "1800000001.000000");
});
