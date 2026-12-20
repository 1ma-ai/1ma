import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createServer } from "node:https";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { BOT_USER } from "../../e2e/bots/telegram.mjs";

const sudo = (...args) => execFileSync("sudo", args, { encoding: "utf8" }).trim();
const system = (...args) => sudo("systemctl", ...args);
const table = (messageId) =>
  JSON.parse(
    sudo(
      "-u",
      "cloud-service",
      "python3",
      "-I",
      "-c",
      `
import json, sqlite3, sys
db = sqlite3.connect("file:/var/lib/1ma/data/plugins/1ma-bots/data.db?mode=ro", uri=True)
card, status, thread = db.execute("""SELECT a.id,a.status,c.thread_id FROM outward_cards a
    JOIN telegram_conversations c ON a.thread_id=c.thread_id AND a.chat_id=c.chat_id
    WHERE a.message_id=? AND c.chat_id=-555""",(int(sys.argv[1]),)).fetchone()
print(json.dumps(dict(thread=thread,id=card,status=status)))
`,
      String(messageId),
    ),
  );

async function until(check) {
  for (let n = 0; n < 360; n++) {
    if (check()) return;
    await sleep(250);
  }
  throw Error("Telegram did not process the update");
}

export async function exerciseBackup(controller, fake, request, telegram) {
  assert.equal(process.env.GITHUB_ACTIONS, "true");
  assert.equal(system("is-enabled", "1ma-backup.timer"), "enabled");
  assert.equal(system("is-active", "1ma-backup.timer"), "active");
  assert.equal(sudo("stat", "-c", "%U:%a", "/etc/1ma-backup.env"), "root:600");
  assert.equal(fake.accounts.size, 1);
  const poll = async (code) => {
    system("start", "1ma-health.service");
    const { checks } = (await request("status")).health;
    assert.equal(checks.telegram.count, 1);
    assert.equal(checks.telegram.code, code);
    assert.equal(checks.backup.code, "ok");
  };
  const requests = channel("http.server.request.start");
  let active = 0,
    peak = 0;
  const observe = ({ request, response }) => {
    if (!request.url.endsWith("/getUpdates")) return;
    peak = Math.max(peak, ++active);
    response.once("close", () => active--);
  };
  requests.subscribe(observe);
  const cli = (entry, ...args) =>
    sudo(
      "-u",
      "cloud-service",
      "env",
      "-i",
      "-C",
      "/var/lib/1ma",
      "HOME=/var/lib/1ma",
      "BB_SERVER_URL=http://127.0.0.1:38886",
      "BB_DATA_DIR=/var/lib/1ma/data",
      "PATH=/usr/bin:/bin",
      "/opt/company/service/bin/node",
      "/opt/company/service/node_modules/bb-app/dist/" + entry,
      ...args,
    );
  cli("bb-app.js", "env", "set", "NODE_EXTRA_CA_CERTS", "/opt/cert.pem");
  assert.equal((await request("restart")).ok, true);
  let deliveries = 0;
  const sink = createServer(
    { cert: readFileSync("/opt/cert.pem"), key: readFileSync("/opt/test-key.pem") },
    (req, res) => {
      if (req.headers.authorization !== "Bearer fixture") {
        res.writeHead(401).end();
        return;
      }
      deliveries++;
      res.end();
    },
  );
  sink.listen(0, "127.0.0.1");
  await once(sink, "listening");
  try {
    const owner = { id: 5005, is_bot: false, first_name: "Owner", language_code: "en" };
    const result = await controller.request({
      op: "connector_add",
      company: "lipa",
      kind: "webhook",
      content:
        "WEBHOOK_URL='https://127.0.0.1:" + sink.address().port + "/'\nWEBHOOK_TOKEN='fixture'\n",
    });
    assert.equal(result.ok, true);
    const bot = sudo(
      "-u",
      "cloud-service",
      "python3",
      "-I",
      "-c",
      "import sqlite3;print(sqlite3.connect('file:/var/lib/1ma/data/plugins/1ma-bots/data.db?mode=ro', uri=True).execute('SELECT id FROM bots').fetchone()[0])",
    );
    const pkg = (...args) => JSON.parse(cli("bb.js", "bot", "package", ...args));
    const base = pkg("export", bot);
    assert.equal(base.version, 2);
    assert.equal(base.approvalRules.outward, "requester-or-responsible");
    assert.ok(base.toolGrants.includes("bot_propose_webhook"));
    assert.deepEqual(base.routines, []);
    const group = { id: -555, type: "group", title: "Team" };
    const staff = { ...owner, id: 5006, first_name: "Staff" };
    const start = telegram.sent().length;
    telegram.sendIn(
      group,
      staff,
      "@" + BOT_USER.username + " WEBHOOK_TURN Post an empty JSON object",
    );
    const proposal = () =>
      telegram
        .sent()
        .slice(start)
        .find(
          ({ params }) =>
            params.chat_id === group.id &&
            params.reply_markup?.inline_keyboard?.[0][0].callback_data?.startsWith("oa:"),
        );
    await until(
      () =>
        proposal() &&
        telegram
          .sent()
          .slice(start)
          .some(({ params }) => params.text?.includes("Proposal complete")),
    );
    const { messageId, params } = proposal();
    const card = table(messageId);
    assert.equal(card.status, "pending");
    const approve = params.reply_markup.inline_keyboard[0][0].callback_data;
    assert.equal(approve, "oa:" + card.id);
    const press = (from) => {
      const click = telegram.press(from, messageId, approve);
      click.callback_query.message.chat = group;
      return click;
    };
    const wrong = press({ ...staff, id: 5007 });
    await until(() => telegram.sent("getUpdates").some((c) => c.params.offset > wrong.update_id));
    assert.equal(deliveries, 0);
    assert.equal(table(messageId).status, "pending");
    sudo("-u", "1ma-worker", "touch", "/var/lib/1ma-worker/retained");
    const copy = await request("backup_now");
    if (!copy.ok) {
      const journal = sudo(
        "journalctl",
        "-u",
        "1ma-backup.service",
        "-o",
        "cat",
        "--no-pager",
        "-n",
        "20",
      );
      const code = journal
        .split("\n")
        .find((line) => /^(stage|operation|backup|forget)-failed$/.test(line));
      assert.fail(code ?? "backup service unavailable");
    }
    await poll("ok");
    console.log("Nightly service stored the copy and health reported success");
    const { snapshots } = await request("snapshots");
    const { id, time } = snapshots[0];
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.ok(time > 0);
    assert.deepEqual(snapshots[0], { id, time });
    sudo("bash", "cloud/provision/storage-fixture", "isolation");
    console.log("SFTP isolation verified");
    const confirm = () => press(staff);
    confirm();
    await until(() => deliveries === 1 && table(messageId).status === "sent");
    await poll("ok");

    console.log("Confirmed one delivery to the local webhook");
    system("start", "1ma-health.service");
    // This process also serves Telegram. Drain the old poll during shutdown
    // so it can't arrive in the restored company's observation window.
    await promisify(execFile)("sudo", [
      "systemctl",
      "stop",
      "company.service",
      "1ma-proxy.service",
    ]);
    await until(() => active === 0);
    for (const unit of ["company.service", "1ma-proxy.service"]) {
      const state = system("show", "-p", "ActiveState", "--value", unit);
      assert.ok(["inactive", "failed"].includes(state));
      console.log("Before deleting the disposable data", unit, state);
    }
    sudo("rm", "-rf", "/var/lib/1ma", "/var/lib/1ma-proxy", "/var/lib/1ma-worker");
    const polls = () => telegram.sent("getUpdates").length;
    const before = polls();
    const restored = await controller.request({
      company: "lipa",
      op: "recover_data",
      snapshot: id,
    });
    if (!restored.ok) {
      for (const unit of ["company.service", "1ma-proxy.service", "1ma-health.timer"])
        console.log(unit, system("show", "-p", "ActiveState,Result,NRestarts", unit));
      for (const file of ["blocked", "previous"]) {
        const path = "/var/lib/1ma-backup/" + file;
        console.log(file, spawnSync("sudo", ["test", "-e", path]).status === 0);
      }
      const marker = spawnSync("sudo", ["grep", "-qF", id, "/var/lib/1ma-backup/restored-from"]);
      console.log("Published nightly snapshot", marker.status === 0);
    }
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.equal(system("is-active", "1ma-health.timer"), "active");
    assert.equal(sudo("cat", "/run/restore-observed"), "inactive");
    assert.deepEqual(table(messageId), { ...card, status: "expired" });
    sudo("-u", "1ma-worker", "test", "-f", "/var/lib/1ma-worker/retained");
    await poll("paused");
    const answers = () =>
      telegram
        .sent()
        .filter((c) => c.params.chat_id === -555 && c.params.text.includes("120 minutes")).length;
    const callbacks = () => telegram.sent("answerCallbackQuery").length;
    const initial = answers(),
      clicks = callbacks();
    confirm();
    const message = () =>
      telegram.sendIn(
        { id: -555, type: "group", title: "Team" },
        { ...owner, id: 5006, first_name: "Staff" },
        "@" + BOT_USER.username + " How many minutes in two hours?",
      );
    message();
    await sleep(5500);
    assert.equal(polls(), before);
    assert.equal(answers(), initial);
    assert.equal(callbacks(), clicks);
    assert.equal((await request("resume")).ok, true);
    await until(() => polls() > before && callbacks() > clicks);
    message();
    await until(() => answers() > initial);
    assert.equal(table(messageId).thread, card.thread);
    assert.equal(table(messageId).status, "expired");
    assert.equal(deliveries, 1);
    assert.equal(peak, 1);
    await poll("ok");
    console.log(
      "Restored conversation and worker state, paused poller and expired approval verified",
    );
  } finally {
    requests.unsubscribe(observe);
    sink.close();
  }
  await request("delete");
  await controller.tick();
  assert.equal(fake.accounts.size, 1);
  controller.now = () => Date.now() + 8 * 86400000;
  await controller.tick();
  await controller.tick();
  assert.equal(controller.get("lipa").state, "deleted");
  assert.equal(fake.accounts.size, 0);
  sudo("bash", "cloud/provision/storage-fixture", "removed");
}
