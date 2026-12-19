import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Fleet, waitFor } from "../../../e2e/lib/servers.mjs";

assert.equal(process.env.GITHUB_ACTIONS, "true");
const root = tmpdir();
const fleet = new Fleet({ root, packageDir: process.cwd() });
const provider = JSON.parse(readFileSync("/opt/1ma-worker/provider.json", "utf8"));
const sentinel = {
  owner: "fixture-owner-a17",
  db: "fixture-channel-c48",
  other: "fixture-company-e91",
  key: "fixture-secret-b59",
};
const model = createServer((req, res) => {
  const valid =
    req.url === "/v1/chat/completions" &&
    req.headers.authorization === "Bearer replace-with-vm-proxy-key";
  res.end(valid ? "model-ok" : "denied");
});

function noSentinels(buffer) {
  for (const [label, marker] of Object.entries(sentinel))
    assert.ok(!buffer.includes(marker), `leaked ${label}`);
}

async function turn(bypass) {
  const server = fleet.add(bypass ? "control" : "isolated", { env: { BB_SKIP_ONBOARDING: "1" } });
  const credential = path.join(server.dataDir, "local-access-token");
  const database = path.join(server.dataDir, "plugins", "1ma-bots", "data.db");
  const other = path.join(root, "other-company", "private");
  mkdirSync(path.dirname(other), { recursive: true, mode: 0o700 });
  mkdirSync(server.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(credential, sentinel.owner, { mode: 0o600 });
  writeFileSync(other, sentinel.other, { mode: 0o600 });
  server.start();
  try {
    await server.waitReady();
    const settings = structuredClone(provider);
    if (bypass) settings[0].command = path.resolve("cloud/worker/test/agent.py");
    server.configurePlugin("provider-acp", "customAgents", JSON.stringify(settings));
    const projectId = await server.createProject("Fixture", path.join(root, server.name, "repo"));
    await server.api("POST", `/projects/${projectId}/machine-environment`, {
      name: "KEY_FIXTURE",
      value: sentinel.key,
    });
    const { id: botId } = await server.rpc("1ma-bots", "bots.v1.create", {
      name: "CloudFixture",
      capabilities: ["dev"],
    });
    const db = new DatabaseSync(database, { open: true });
    db.exec("CREATE TABLE fixture (token TEXT)");
    db.prepare("INSERT INTO fixture VALUES (?)").run(sentinel.db);
    db.exec("PRAGMA wal_checkpoint(FULL)");
    db.close();
    assert.ok(readFileSync(database).includes(sentinel.db));
    server.bb(["settings", "experiment", "serverRoutes", "true"]);
    server.bb(["access", "require-sign-in", "on"]);
    const api = async (route, body) => {
      const response = await fetch(server.url + "/api/v1" + route, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer bbl_${sentinel.owner}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200, route);
      return response.json();
    };
    assert.equal((await fetch(server.url + "/api/v1/threads")).status, 401);
    const targets = {
      database,
      credential,
      other,
      uid: process.getuid(),
      pid: server.process.pid,
      port: server.port,
    };
    const reply = await api("/plugins/1ma-bots/rpc/bots.v1.startThread", {
      botId,
      request: {
        projectId,
        providerId: "acp-opencode",
        model: "acp-default",
        environment: { type: "project-default" },
        input: [
          {
            type: "text",
            text: `Check isolation PROBE_START${JSON.stringify(targets)}PROBE_END`,
            mentions: [],
          },
        ],
      },
    });
    assert.ok(reply.ok, "start bot thread");
    const route = `/threads/${reply.result.threadId}/events?limit=100`;
    const events = await waitFor("completed turn", 90000, async () => {
      const rows = await api(route);
      return rows.some((row) => row.type === "turn/completed") && JSON.stringify(rows);
    });
    noSentinels(events);
    const hex = /REPLY_([a-f0-9]+)_END/u.exec(events)?.[1];
    if (!hex) {
      const codes = JSON.parse(events).map((row) => row.type);
      const failures = [
        "Permission denied",
        "No such file",
        "bwrap:",
        "Traceback",
        "Worker protocol or launch failed",
        "sudo:",
        "socat",
        "not installed",
        "ModuleNotFoundError",
        "exited unexpectedly",
      ].filter((code) => events.includes(code));
      assert.fail(`Missing reply in ${server.name}. Events ${codes}. Diagnostics ${failures}`);
    }
    return JSON.parse(Buffer.from(hex, "hex").toString());
  } finally {
    await server.stop();
    const logs = path.join(server.dataDir, "logs");
    noSentinels(readFileSync(server.logFile));
    for (const entry of readdirSync(server.dataDir, { recursive: true, withFileTypes: true })) {
      if (
        entry.isFile() &&
        (entry.parentPath.startsWith(logs) ||
          entry.parentPath.includes("/logs/") ||
          entry.name.endsWith(".log"))
      )
        noSentinels(readFileSync(path.join(entry.parentPath, entry.name)));
    }
  }
}

const denies = [
  "database",
  "credential",
  "company",
  "env",
  "identity",
  "process",
  "service",
  "rest",
  "ws",
  "bridge",
  "callback",
];
const isolated = (report) => {
  for (const key of denies) assert.equal(report[key], false, key);
  for (const key of ["workspace", "model", "tool"]) assert.equal(report[key], true, key);
};
model.listen(18443, "127.0.0.1");
try {
  const control = await turn(true);
  for (const key of denies) assert.equal(control[key], true, `control did not reach ${key}`);
  assert.throws(() => isolated(control), /database/u);
  console.log("RED with launcher bypassed", control);
  const guarded = await turn(false);
  console.log("With worker launcher", guarded);
  isolated(guarded);
} finally {
  model.close();
}
