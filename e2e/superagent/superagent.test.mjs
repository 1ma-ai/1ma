import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { GH_ALLOW } from "./github-paths.mjs";
import { Server, requireEnv, waitFor } from "../lib/servers.mjs";

const root = requireEnv("E2E_ROOT");
const pluginDir = path.resolve(import.meta.dirname, "../../plugins/1ma-superagent");
const packageDir = path.join(root, "server-package");
const PLUGIN = "1ma-superagent";

const ghFixtures = path.join(root, "github.json");
const ghLog = path.join(root, "gh-calls.log");
const fakeGhDir = path.resolve(import.meta.dirname, "../lib/fake-gh");
const REMOTE = "https://github.com/example/app.git";
const journal = path.join(root, "journal.jsonl");
const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);
const HEAD_C = "c".repeat(40);
let github = {};

function setGithub(routes) {
  github = { ...github, ...routes };
  writeFileSync(ghFixtures, JSON.stringify(github));
}
const REPOS = JSON.stringify([
  { repo: "example/app", accounts: { mac: ["mac-bot"], linux: ["linux-bot"] } },
]);

const PULLS_OPENED_AT = new Date(Date.now() - 60 * 60 * 1000).toISOString();

function apiPull(number, author, ref) {
  return {
    number,
    state: "open",
    merged_at: null,
    created_at: PULLS_OPENED_AT,
    updated_at: new Date().toISOString(),
    user: { login: author },
    head: { ref, sha: `sha${number}`, repo: { full_name: "example/app" } },
    base: { repo: { full_name: "example/app" } },
  };
}

function claim(number, branch) {
  return { claims: [{ repo: "example/app", number, branch, claimedAt: Date.now() }] };
}

writeFileSync(ghFixtures, JSON.stringify({}));
writeFileSync(
  journal,
  [{ outcome: "push-intent", base: HEAD_A }, { outcome: "merged" }]
    .map((entry) =>
      JSON.stringify({
        author: "release-train",
        repo: "example/app",
        token: "t1",
        final_sha: HEAD_B,
        ...entry,
      }),
    )
    .join("\n") + "\n",
);

const control = new Server({
  name: "control",
  port: 39886,
  daemonPort: 39896,
  root,
  packageDir,
  env: {
    PATH: `${fakeGhDir}${path.delimiter}${process.env.PATH ?? ""}`,
    E2E_GH_FIXTURES: ghFixtures,
    E2E_GH_LOG: ghLog,
    E2E_GH_ALLOW: GH_ALLOW,
  },
});
const executor = new Server({ name: "executor", port: 39887, daemonPort: 39897, root, packageDir });

async function spawnPendingChat(server, projectId, title) {
  const thread = server.bbJson([
    "thread",
    "spawn",
    "--project",
    projectId,
    "--provider",
    "claude-code",
    "--model",
    "claude-haiku-5-5",
    "--prompt",
    "e2e placeholder, never sent",
    "--send-at",
    "7d",
    "--title",
    title,
  ]);
  return thread.id;
}

const TOKEN = "e2e-relay-token-".padEnd(40, "x");

// Sent the way the executor sends it: no session, only the relay token in the body.
async function exchange(token) {
  const response = await fetch(`${control.url}/api/v1/plugins/${PLUGIN}/rpc/relay.v1.exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      protocol: 1,
      server: "linux",
      token,
      control: null,
      snapshot: {
        observedAt: Date.now(),
        completeness: "complete",
        items: { threads: [], environments: [], projects: [] },
      },
      metadata: { read: [], rows: [] },
      dirty: [],
      models: [],
      waits: [],
      acks: [],
    }),
    redirect: "error",
  });
  assert.equal(response.status, 200);
  return response.json();
}

describe("1ma-superagent on two 1ma servers", () => {
  const chats = {};

  before(async () => {
    control.start();
    executor.start();
    await Promise.all([control.waitReady(), executor.waitReady()]);
    for (const server of [control, executor]) server.bb(["plugin", "install", pluginDir, "--yes"]);
    control.bb(["plugin", "config", PLUGIN, "set", "role", "control"]);
    control.bb(["plugin", "config", PLUGIN, "set", "linuxServerUrl", executor.url]);
    for (const server of [control, executor]) {
      server.bb(["plugin", "config", PLUGIN, "set", "repos", REPOS]);
    }
    const controlProject = await control.createProject(
      "control-app",
      path.join(root, "repos/control-app"),
      REMOTE,
    );
    const executorProject = await executor.createProject(
      "executor-app",
      path.join(root, "repos/executor-app"),
      REMOTE,
    );
    chats.control = await spawnPendingChat(control, controlProject, "control chat");
    chats.executor = await spawnPendingChat(executor, executorProject, "executor chat");
    chats.bot = await spawnPendingChat(control, controlProject, "main bot");
    control.bb(["plugin", "config", PLUGIN, "set", "mainBotThreadId", chats.bot]);
    const hostData = path.join(control.dataDir, "plugins", PLUGIN, "host-data");
    mkdirSync(hostData, { recursive: true });
    writeFileSync(path.join(hostData, "settings.json"), JSON.stringify({ trainJournal: journal }));
    control.bb(["plugin", "config", PLUGIN, "set", "mainCheckEnabled", "true"]);
  });

  after(async () => {
    await Promise.all([control.stop(), executor.stop()]);
  });

  it("records the chats of both servers in the work record", async () => {
    const result = await waitFor("both chats in work.v1.list", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      const ids = new Set(
        list.works.map((work) => `${work.source.serverId}:${work.source.threadId}`),
      );
      return ids.has(`mac:${chats.control}`) && ids.has(`linux:${chats.executor}`) ? list : null;
    });
    const linux = result.servers.find((server) => server.id === "linux");
    assert.equal(linux?.completeness, "complete");
    assert.equal(linux?.lastError, null);
  });

  it("links a PR claimed by a chat on the executor server and refuses a claim from the wrong server", async () => {
    setGithub({
      "/repos/example/app/pulls": [
        apiPull(7, "linux-bot", "feature/seven"),
        apiPull(8, "linux-bot", "feature/eight"),
      ],
      "/repos/example/app/pulls/7": apiPull(7, "linux-bot", "feature/seven"),
      "/repos/example/app/pulls/8": apiPull(8, "linux-bot", "feature/eight"),
    });
    await executor.api("PATCH", `/threads/${chats.executor}/plugin-metadata`, {
      pluginId: PLUGIN,
      set: claim(7, "feature/seven"),
    });
    await control.api("PATCH", `/threads/${chats.control}/plugin-metadata`, {
      pluginId: PLUGIN,
      set: claim(8, "feature/eight"),
    });
    const result = await waitFor("PR #7 linked to the executor chat", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.pullRequests", {});
      const seven = list.pullRequests.find((pr) => pr.number === 7);
      return seven?.link.kind === "claim" ? list : null;
    });
    const seven = result.pullRequests.find((pr) => pr.number === 7);
    assert.deepEqual(
      { kind: seven.link.kind, serverId: seven.link.serverId, threadId: seven.link.threadId },
      { kind: "claim", serverId: "linux", threadId: chats.executor },
    );
    const eight = result.pullRequests.find((pr) => pr.number === 8);
    assert.equal(eight.link.kind, null);
    assert.equal(
      eight.link.problem,
      "the pull request author is not a GitHub account of the mac server",
    );
    const work = (await control.rpc(PLUGIN, "work.v1.list", {})).works.find(
      (candidate) => candidate.source.threadId === chats.executor,
    );
    assert.deepEqual(
      work.pullRequests.map((pr) => pr.number),
      [7],
    );
  });

  it("asks the owner in the bot chat about a commit in main the train did not write, without a model turn", async () => {
    setGithub({ "/repos/example/app/commits": [{ sha: HEAD_A }] });
    await waitFor("main baseline", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      return list.releases.some((row) => row.mainHead === HEAD_A);
    });
    setGithub({ "/repos/example/app/commits": [{ sha: HEAD_B }] });
    await waitFor("train merge seen", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      return list.releases.some((row) => row.mainHead === HEAD_B && row.state === "ok");
    });
    setGithub({ "/repos/example/app/commits": [{ sha: HEAD_C }] });
    const card = await waitFor("bypass card in the bot chat", 180_000, async () => {
      const pending = await control.api("GET", `/threads/${chats.bot}/interactions`);
      return pending.find(
        (interaction) =>
          interaction.status === "pending" &&
          interaction.payload?.data?.title ===
            "Commit to main outside the release train: example/app",
      );
    });
    assert.equal(card.origin.pluginId, PLUGIN);
    const option = card.payload.data.options[0];
    assert.equal(option.recommended, true);
    const { questionId, token } = card.payload.data;
    const decided = await control.rpc(PLUGIN, "questions.v1.decide", {
      questionId,
      token,
      optionId: option.id,
    });
    assert.equal(decided.outcome, "applied");
    const answer = { value: { token, optionId: option.id } };
    await control.api("POST", `/threads/${chats.bot}/interactions/${card.id}/respond`, answer);
    await assert.rejects(
      control.api("POST", `/threads/${chats.bot}/interactions/${card.id}/respond`, answer),
      /→ (409|400)/,
    );
    const waiting = await waitFor("question answered", 60_000, async () => {
      const result = await control.rpc(PLUGIN, "work.v1.waiting", null);
      return result.questions.every((question) => question.kind !== "main_bypass") ? result : null;
    });
    assert.ok(waiting);
    const bot = await control.api("GET", `/threads/${chats.bot}`);
    assert.equal(bot.status, "pending", "answering a card must not start the bot's model");
  });

  it("shows the executor server as not seen while it is down", async () => {
    await executor.stop();
    const result = await waitFor("linux marked failed", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      const linux = list.servers.find((server) => server.id === "linux");
      return linux?.completeness === "failed" ? list : null;
    });
    const linux = result.servers.find((server) => server.id === "linux");
    assert.notEqual(linux.lastSeenAt, null);
    assert.ok(linux.lastAttemptAt > linux.lastSeenAt);
    assert.ok(
      result.works.some((work) => work.source.serverId === "linux" && work.state !== "closed"),
      "a server that did not answer must not close its chats",
    );
  });

  it("sees the executor server again after it comes back, and the executor runs no passes", async () => {
    executor.start();
    await executor.waitReady();
    await waitFor("linux complete again", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      return list.servers.find((server) => server.id === "linux")?.completeness === "complete";
    });
    const list = await executor.rpc(PLUGIN, "work.v1.list", {});
    assert.deepEqual(list.works, []);
    assert.deepEqual(list.servers, []);
  });

  it("refuses a relay exchange while the control reads the executor by pull", async () => {
    assert.deepEqual(await exchange(TOKEN), {
      ok: true,
      result: { ok: false, refusal: "not_relay" },
    });
  });

  it("sees the executor server through its own calls once both switch to relay", async () => {
    control.bb(["plugin", "config", PLUGIN, "set", "peerTransport", "relay"]);
    control.bb(["plugin", "config", PLUGIN, "set", "relayPeers", JSON.stringify({ linux: TOKEN })]);
    executor.bb(["plugin", "config", PLUGIN, "set", "serverName", "linux"]);
    executor.bb(["plugin", "config", PLUGIN, "set", "controlServerUrl", control.url]);
    executor.bb(["plugin", "config", PLUGIN, "set", "controlToken", "w".repeat(40)]);
    executor.bb(["plugin", "config", PLUGIN, "set", "peerTransport", "relay"]);
    await waitFor("the control refuses a wrong token", 60_000, async () => {
      const answer = await exchange("w".repeat(40));
      return answer.result?.refusal === "unauthorized" ? answer : null;
    });
    const refused = await waitFor("linux never called in", 180_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      return list.servers.find((server) => server.id === "linux")?.lastError === "never called in"
        ? list
        : null;
    });
    assert.ok(
      refused.settingsProblems.includes(
        "Pull peer URL is ignored while the peer transport is relay.",
      ),
    );
    executor.bb(["plugin", "config", PLUGIN, "set", "controlToken", TOKEN]);
    await waitFor("linux seen through relay", 240_000, async () => {
      const list = await control.rpc(PLUGIN, "work.v1.list", {});
      const linux = list.servers.find((server) => server.id === "linux");
      return linux?.completeness === "complete" &&
        list.works.some((work) => work.source.threadId === chats.executor)
        ? list
        : null;
    });
  });

  it("asks gh only for GET reads of pull requests and commits", () => {
    const calls = readFileSync(ghLog, "utf8")
      .split("\n")
      .filter((line) => line !== "");
    assert.ok(
      calls.some((line) => line.startsWith("/repos/")),
      "the plugin read GitHub through gh",
    );
    assert.deepEqual(
      calls.filter((line) => line.startsWith("REJECTED")),
      [],
    );
  });
});
