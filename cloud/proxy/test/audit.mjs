import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

const base = "/var/lib/1ma-proxy/";
const vendor = "fixture-vendor-never-disclose";
const worker = JSON.parse(readFileSync("/opt/1ma-worker/proxy.json", "utf8"));
const calls = () =>
  readFileSync(base + "calls", "utf8")
    .trim()
    .split("\n").length;
const db = new DatabaseSync(base + "usage.db", { readOnly: true });
const rows = () => db.prepare("SELECT * FROM usage").all();
const clean = (value) => assert.ok(!value.includes(vendor), "vendor credential escaped");
assert.throws(() => clean(vendor), /credential escaped/u);
assert.ok(readFileSync(base + "tool", "utf8").includes("read"));
assert.ok(calls() >= 4, "expected setup and both turns");
assert.equal(rows().length, calls());
const ask = async () => {
  const response = await fetch("http://127.0.0.1:" + worker.port + "/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer " + worker.key, "content-type": "application/json" },
    body: JSON.stringify({
      model: worker.model,
      messages: [{ role: "user", content: "fixture-private-text" }],
    }),
  });
  clean(await response.text());
  return response.status;
};
// Fixture limit 99204, reservation 98304, each settlement 30. The 31st fits exactly.
const remaining = 31 - calls();
assert.ok(remaining >= 0);
for (let i = 0; i < remaining; i++) {
  // Each settlement releases budget for the next request.
  // oxlint-disable-next-line no-await-in-loop
  assert.equal(await ask(), 200);
}
assert.equal(calls(), 31);
assert.equal(await ask(), 429);
assert.equal(calls(), 31);
assert.equal(rows().length, 31);
for (const row of rows()) {
  assert.equal(row.model, "fixture");
  assert.equal(row.outcome, "ok");
  assert.equal(row.input, 12);
  assert.equal(row.output, 2);
  assert.equal(row.cost, 30);
}
db.close();
const ledger = readFileSync(base + "usage.db");
clean(ledger);
assert.ok(!ledger.includes("fixture-private-text"));
clean(
  execFileSync("journalctl", [
    "--no-pager",
    "-u",
    "1ma-proxy",
    "-u",
    "1ma-setup",
    "-u",
    "1ma-gate@*",
  ]),
);
console.log("Matched provider and ledger counts. Over-budget call refused before dispatch.");
