import { execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { setInterval as interval } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { issueKeyLink } from "../issue.mjs";

const [host] = process.argv.slice(2);
const secret = "fixture-vendor-never-disclose";
const base = "/var/lib/1ma-proxy/";
const sent = () =>
  readFileSync(base + "sent", "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
const wait = async (check) => {
  const deadline = Date.now() + 10000;
  for await (const _ of interval(100)) {
    if (check()) return;
    if (Date.now() > deadline) break;
  }
  assert.fail("State change timed out");
};
function signed(id, age = 0) {
  const fields = {
    auth_date: String(Math.floor(Date.now() / 1000) - age),
    user: JSON.stringify({ id }),
  };
  const token = createHmac("sha256", "WebAppData").update("42:fixture").digest();
  const hash = createHmac("sha256", token)
    .update("auth_date=" + fields.auth_date + "\nuser=" + fields.user)
    .digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}
function outside(port, path = "/", body) {
  const result = spawnSync(
    "ip",
    [
      "netns",
      "exec",
      "outside",
      "curl",
      "--noproxy",
      "*",
      "-s",
      "--connect-timeout",
      "1",
      "--max-time",
      "5",
      "--cacert",
      "/opt/cert.pem",
      "--resolve",
      host + ":" + port + ":192.0.2.1",
      ...(body
        ? [
            "-H",
            "Content-Type: application/json",
            "-H",
            "Origin: https://" + host,
            "--data-binary",
            "@-",
          ]
        : []),
      "-w",
      "\n%{http_code}",
      (port === 443 ? "https://" : "http://") + host + ":" + port + path,
    ],
    { encoding: "utf8", input: JSON.stringify(body) },
  );
  assert.ok(!result.stdout.includes(secret));
  if ([7, 28].includes(result.status)) return 0;
  assert.equal(result.status, 0);
  return +result.stdout.slice(-3);
}
function privateOnly() {
  execFileSync("ip", [
    "netns",
    "exec",
    "company",
    "curl",
    "--noproxy",
    "*",
    "-fsS",
    "http://127.0.0.1:38886/health",
  ]);
  const internal = execFileSync("ip", ["netns", "exec", "company", "ss", "-ltnH"], {
    encoding: "utf8",
  });
  assert.ok(internal.includes("127.0.0.1:18443"));
  for (const port of [18443, 38886, 38896, 18444]) assert.equal(outside(port), 0);
}
await wait(() => existsSync("/run/1ma-proxy/issue.sock"));
privateOnly();
assert.equal(outside(443), 0);
await issueKeyLink(42, "en");
const [message] = sent();
assert.equal(message.chat_id, 42);
const path = new URL(message.reply_markup.inline_keyboard[0][0].web_app.url).pathname;
privateOnly();
for (const other of [
  "/",
  "/v1/chat/completions",
  "/health",
  path + "a",
  "/setup/" + "b".repeat(64),
])
  assert.equal(outside(443, other), 404);
assert.equal(outside(443, path), 200);
assert.equal(outside(443, path, { data: signed(43), key: secret }), 404);
assert.equal(outside(443, path, { data: signed(42, 1801), key: secret }), 404);
assert.ok(!existsSync(base + "calls"));
const data = signed(42);
assert.equal(outside(443, path, { data }), 200);
assert.equal(outside(443, path, { data, key: secret }), 200);
await wait(() => sent().length === 2);
assert.equal(sent()[1].chat_id, 42);
await wait(
  () => !execFileSync("ip", ["netns", "exec", "company", "ss", "-ltnH", "sport = :443"]).length,
);
assert.equal(outside(443, path, { data, key: secret }), 0);
privateOnly();
assert.equal(readFileSync(base + "calls", "utf8"), "call\n");
assert.ok(!JSON.stringify(sent()).includes(secret));
const db = new DatabaseSync(base + "usage.db", { readOnly: true });
const rows = db.prepare("select * from usage").all();
assert.equal(rows.length, 1);
assert.equal(rows[0].cost, 30);
assert.equal(rows[0].purpose, "setup");
db.close();
console.log("Temporary HTTPS and private ports verified across issuance, key check and close");
