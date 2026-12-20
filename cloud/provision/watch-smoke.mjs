import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { clean } from "./onboarding.mjs";

const sudo = (...args) => execFileSync("sudo", args, { encoding: "utf8" }).trim();
const system = (...args) => sudo("systemctl", ...args);
const drift = (file, input) => execFileSync("sudo", ["tee", "-a", file], { input });
const timer = "1ma-health.timer";
const service = "1ma-health.service";

export async function exerciseWatch(controller, fake, request) {
  assert.equal(system("is-enabled", timer), "enabled");
  assert.equal(system("is-active", timer), "active");
  assert.equal(sudo("stat", "-c", "%U", "/opt/company/service/cloud/health/agent.mjs"), "root");
  const status = async () => (await request("status")).health;
  const first = await status();
  console.log(
    sudo("journalctl", "--no-pager", "-u", service, "-n", "20", "-g", "^DropTrace ", "-o", "cat"),
  );
  console.log(
    sudo(
      "systemd-run",
      "--quiet",
      "--pipe",
      "--wait",
      "--collect",
      "--property=NoNewPrivileges=true",
      "--property=PrivateTmp=true",
      "--property=ProtectSystem=strict",
      "--property=ProtectHome=true",
      "--property=RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
      "/opt/company/service/bin/node",
      "/opt/capabilities.mjs",
    ),
  );
  console.log("Timer sample", first.checks?.telegram);
  assert.equal(first.overall, "ok", JSON.stringify(first));
  assert.equal(first.checks.telegram.count, 1);
  assert.equal(first.checks.budget.code, "ok");

  const { pollAlerts } = await import("../../plugins/1ma-cloud/dist/alerts.js");
  const pushes = [];
  const events = [];
  const kv = new Map();
  const address = "https://hooks.1ma.ai/h/rtn_0123456789abcdef/" + "x".repeat(43);
  const poll = () =>
    pollAlerts(
      {
        sdk: {
          plugins: {
            async callRpc({ pluginId, method, input }) {
              if (pluginId === "1ma-bots" && method === "bots.v2.routine")
                return { name: "On call", message: "Check health" };
              assert.equal(pluginId, "push-notifications");
              assert.equal(method, "notifications.send");
              pushes.push(clean(input));
              return { ok: true, channels: ["web"] };
            },
          },
        },
        storage: { kv },
      },
      { url: "http://127.0.0.1:18442", token: "scope", address },
      new AbortController().signal,
      async (url, init) => {
        const data = JSON.parse(init.body);
        if (url === address) {
          events.push(clean(data));
          return Response.json({ status: "accepted" }, { status: 202 });
        }
        assert.equal(url, "http://127.0.0.1:18442/v1");
        return Response.json(await controller.request(data));
      },
    );
  const watch = async () => {
    await controller.watch();
    await poll();
    assert.equal(events.length, pushes.length);
  };
  const sample = async () => {
    await sleep(1100);
    system("start", service);
    const current = await status();
    await watch();
    return current;
  };
  const green = async () => {
    const current = await sample();
    assert.equal(current.overall, "ok", JSON.stringify(current));
  };
  await watch();
  const pid = () => system("show", "-p", "MainPID", "--value", "company");
  const before = pid();
  assert.equal((await request("pause")).ok, true);
  assert.equal((await sample()).checks.telegram.code, "paused");
  assert.equal(pid(), before);
  assert.equal((await request("resume")).ok, true);
  await green();
  assert.equal(events.length, 0);

  // Force the timer's own repair path by disabling systemd's faster fallback.
  const drop = "/run/systemd/system/company.service.d/restart.conf";
  drift(drop, "[Service]\nRestart=no\n");
  system("daemon-reload");
  system("kill", "-s", "KILL", "company.service");
  assert.equal((await sample()).overall, "red");
  assert.equal(events.length, 1);
  assert.ok(events[0].checks.includes("server.down"));
  await sample();
  assert.equal(events.length, 1);
  for (
    let i = 0;
    i < 120 && system("show", "-p", "ActiveState", "--value", "company") !== "active";
    i++
  )
    await sleep(1000);
  assert.equal(system("is-active", "company"), "active");
  assert.notEqual(pid(), before);
  sudo("rm", drop);
  system("daemon-reload");
  await green();
  assert.equal(events.length, 2);

  system("disable", "--now", timer);
  drift("/etc/systemd/system/" + timer, "\n[Timer]\nOnUnitActiveSec=1d\n");
  system("daemon-reload");
  const units = (await request("diagnostics")).units;
  assert.equal(units.find((u) => u.unit === timer).state, "inactive");
  assert.ok(units.some((u) => u.unit === service));
  const last = await status();
  const real = controller.now;
  for (let minute = 1; minute <= 4; minute++) {
    controller.now = () => (last.time + minute * 60) * 1000;
    await watch();
    assert.equal(events.length, minute === 4 ? 3 : 2);
  }
  controller.now = real;
  assert.deepEqual(events[2].checks, ["health.stale"]);
  assert.deepEqual((await request("restore_settings")).changed.toSorted(), ["1ma-bots", timer]);
  assert.equal(system("is-enabled", timer), "enabled");
  assert.equal(system("is-active", timer), "active");
  await green();
  assert.equal(events.length, 4);

  // The fake VM shares the runner. Cut its real SSH path during the power loss.
  fake.servers[0].status = "off";
  sudo("nft", "add", "table", "inet", "outage");
  try {
    sudo(
      "nft",
      "add",
      "chain",
      "inet",
      "outage",
      "output",
      "{ type filter hook output priority 0; }",
    );
    sudo(
      "nft",
      "add",
      "rule",
      "inet",
      "outage",
      "output",
      "ip",
      "daddr",
      "127.0.0.1",
      "tcp",
      "dport",
      "22",
      "reject",
    );
    const start = Date.now();
    for (let minute = 1; minute <= 3; minute++) {
      controller.now = () => start + minute * 60000;
      await watch();
      assert.equal(events.length, minute === 3 ? 5 : 4);
    }
    assert.deepEqual(events[4].checks, ["health.unavailable"]);
  } finally {
    controller.now = real;
    sudo("nft", "delete", "table", "inet", "outage");
    fake.servers[0].status = "running";
  }
  await green();
  assert.equal(events.length, 6);
  for (const [i, event] of events.entries()) {
    assert.deepEqual(Object.keys(event).toSorted(), ["checks", "company", "since", "state"]);
    assert.equal(event.company, "lipa");
    assert.equal(event.state, i % 2 ? "closed" : "open");
    assert.equal(typeof event.since, "number");
    assert.deepEqual(pushes[i], {
      title: "1ma Cloud: lipa",
      body:
        i % 2
          ? "Fixed: all checks are green again."
          : "Server needs attention: " + event.checks.join(", ") + ". The on-call agent is on it.",
    });
  }
  assert.doesNotMatch(
    JSON.stringify([events, pushes]),
    /Owner|Staff|Team|minutes|pair |scope|x{43}/,
  );
}
