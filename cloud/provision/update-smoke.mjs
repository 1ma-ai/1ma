import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { renameSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { BOT_USER } from "../../e2e/bots/telegram.mjs";

const sudo = (...args) => execFileSync("sudo", args, { encoding: "utf8" }).trim();
const system = (...args) => sudo("systemctl", ...args);
const root = "/opt/company/";
const selected = () => sudo("readlink", "-f", root + "current");
const record = (value) =>
  sudo(
    "-u",
    "cloud-service",
    "python3",
    "-I",
    "-c",
    `
import sqlite3, sys
db = sqlite3.connect("file:/var/lib/1ma/data/record.db?mode=rwc", uri=True)
if len(sys.argv)>1:
    db.execute("create table if not exists records(value text)")
    db.execute("insert into records values(?)",(sys.argv[1],))
    db.commit()
print(db.execute("select value from records order by rowid desc limit 1").fetchone()[0])
`,
    ...(value ? [value] : []),
  );

export async function refuse(directory, operation) {
  const marker = join(directory, "promotion.json");
  renameSync(marker, marker + ".held");
  try {
    await operation();
  } finally {
    renameSync(marker + ".held", marker);
  }
  const file = join(directory, "opencode");
  const original = readFileSync(file);
  try {
    writeFileSync(file, "tampered");
    await operation();
  } finally {
    writeFileSync(file, original);
  }
}

export async function exerciseUpdates(controller, request, telegram, first, next, target) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  const old = selected();
  assert.equal(old, root + "releases/" + controller.desired.serviceDigest);
  const check = async (state = "ok") => {
    assert.equal(system("is-active", "1ma-health.timer"), "active");
    system("start", "1ma-health.service");
    const { health } = await request("status");
    assert.equal(health.checks.telegram.count, 1);
    assert.equal(health.checks.telegram.code, state);
    assert.equal(system("is-active", "company.service"), "active");
  };
  let active = 0,
    peak = 0;
  const observe = ({ request, response }) => {
    if (!request.url.endsWith("/getUpdates")) return;
    peak = Math.max(peak, ++active);
    response.once("close", () => active--);
  };
  const events = channel("http.server.request.start");
  events.subscribe(observe);
  try {
    assert.equal(record("before"), "before");
    sudo("-u", "1ma-worker", "touch", "/var/lib/1ma-worker/update-retained");
    const order = controller.get("lipa");
    await refuse(first, () => assert.rejects(controller.install(order, {})));
    controller.desired = { ...controller.desired, ...target };
    await refuse(next, async () =>
      assert.equal((await request("update")).reason, "release_invalid"),
    );
    assert.equal(selected(), old);
    sudo("bash", "cloud/provision/update-fixture", "observe");
    const update = await request("update");
    assert.equal(update.result, "updated", JSON.stringify(update));
    await check();
    assert.equal(selected(), root + "releases/" + target.serviceDigest);
    sudo("test", "-d", old);
    sudo("test", "-f", "/var/lib/1ma-worker/update-retained");
    assert.equal(record(), "before");
    assert.equal(sudo("cat", root + "service/build-id"), "second");
    assert.equal((await request("update")).result, "skipped");
    console.log("Verified second release and retained the prior release and record");
    record("later");
    await refuse(first, async () =>
      assert.equal((await request("rollback")).reason, "release_invalid"),
    );
    const entry = old + "/service/service.mjs";
    sudo("mv", entry, entry + ".held");
    try {
      assert.equal((await request("rollback")).reason, "release_invalid");
    } finally {
      sudo("mv", entry + ".held", entry);
    }
    assert.equal(record(), "later");
    const rollback = await request("rollback");
    assert.equal(rollback.result, "rolled_back", JSON.stringify(rollback));
    await check("paused");
    assert.equal(selected(), old);
    assert.equal(record(), "before");
    assert.equal((await request("resume")).ok, true);
    console.log(
      "Rejected missing promotion and tampering, restored previous release and data on hold",
    );
    record("last");
    sudo("bash", "cloud/provision/update-fixture", "fail");
    controller.db.prepare("insert into orders values(?,?,?)").run(
      "other",
      "another",
      JSON.stringify({
        ...controller.get("lipa"),
        company: "another",
        requestId: "other",
        generation: "b".repeat(32),
      }),
    );
    const failed = await controller.request({ op: "rollout" });
    assert.equal(sudo("cat", "/run/update-migrated"), "yes");
    console.log("The candidate dropped the table and failed startup");
    assert.equal(system("is-active", "1ma-health.timer"), "active");
    assert.deepEqual(failed.results, [{ company: "lipa", result: "update_failed" }]);
    controller.db.prepare("delete from orders where id='other'").run();
    await check();
    assert.equal(selected(), old);
    assert.equal(record(), "last");
    sudo("bash", "cloud/provision/update-fixture", "verify");
    const replies = () =>
      telegram
        .sent()
        .filter((c) => c.params.chat_id === -555 && c.params.text?.includes("120 minutes")).length;
    const before = replies();
    telegram.sendIn(
      { id: -555, type: "group", title: "Team" },
      { id: 5006, is_bot: false, first_name: "Staff", language_code: "en" },
      "@" + BOT_USER.username + " How many minutes in two hours?",
    );
    for (let n = 0; n < 360 && replies() === before; n++) await sleep(250);
    assert.ok(replies() > before);
    assert.equal(peak, 1);
    console.log(
      "Stopped after the canary, undid the migration and answered staff from the old release",
    );
  } finally {
    events.unsubscribe(observe);
  }
}
