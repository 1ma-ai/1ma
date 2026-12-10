import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PrStore } from "./src/pr-store.js";
import { QuestionStore } from "./src/questions.js";
import { MIGRATIONS } from "./src/schema.js";
import type { Executor, ServerId } from "./src/observation.js";
import {
  answerCard,
  fakeExecutor as makeExecutor,
  snapshot,
  threadSummary,
} from "./src/test-helpers.js";
import {
  PASS_SCHEDULE_NAME,
  RELAY_SCHEDULE_NAME,
  STARTUP_SERVICE_NAME,
  createPlugin,
  defaultExecutors,
} from "./server.js";

function fakeExecutor(serverId: ServerId, threads: string[], calls: ServerId[]): Executor {
  return makeExecutor(serverId, {
    async snapshot() {
      calls.push(serverId);
      return snapshot(threads.map((threadId) => threadSummary({ threadId })));
    },
  });
}

async function setup(settings: Record<string, string | boolean> = {}) {
  const calls: ServerId[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "1ma-superagent",
    settings: { role: "control", ...settings },
  });
  await createPlugin({
    executors: () => [
      fakeExecutor("mac", ["thr_mac"], calls),
      fakeExecutor("linux", ["thr_linux"], calls),
    ],
  })(bb);
  return { harness, calls };
}

describe("1ma-superagent server", () => {
  it("records chats of both servers on the scheduled pass and serves them over work.v1", async () => {
    const { harness } = await setup();
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    const result = await harness.behavior.callRpc("work.v1.list", {});
    expect(result).toMatchObject({
      works: expect.arrayContaining([
        expect.objectContaining({
          source: { kind: "owner-chat", serverId: "mac", threadId: "thr_mac" },
        }),
        expect.objectContaining({
          source: { kind: "owner-chat", serverId: "linux", threadId: "thr_linux" },
        }),
      ]),
      servers: [
        expect.objectContaining({ id: "linux", completeness: "complete" }),
        expect.objectContaining({ id: "mac", completeness: "complete" }),
      ],
      nextOffset: null,
    });
    await harness.lifecycle.dispose();
  });

  it.each(["executor", "control"])(
    "offers the reply tool with the claim tool before any claim on a %s server",
    async (role) => {
      const { bb, harness } = createFakePluginHost({
        pluginId: "1ma-superagent",
        settings: { role, repos: JSON.stringify([{ repo: "example/app" }]) },
      });
      await createPlugin({ executors: () => [fakeExecutor("mac", [], [])] })(bb);
      const tools = async (gitRemoteUrl: string) =>
        (
          await harness.behavior.resolveAgentConfiguration(
            makePluginAgentConfigurationContext({
              thread: { id: "thr_author" },
              project: { id: "proj", kind: "standard", name: "App", gitRemoteUrl },
            }),
          )
        ).tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
      expect(await tools("https://github.com/example/app.git")).toEqual(
        expect.arrayContaining(["sa_claim_pr", "sa_review_reply"]),
      );
      expect(await tools("https://github.com/example/other.git")).toEqual(
        expect.not.arrayContaining(["sa_review_reply"]),
      );
      await harness.lifecycle.dispose();
    },
  );

  it("offers the reply tool with the claim tool on a control server whose passes are paused", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: {
        role: "control",
        passEnabled: false,
        repos: JSON.stringify([{ repo: "example/app" }]),
      },
    });
    await createPlugin({ executors: () => [fakeExecutor("mac", [], [])] })(bb);
    const configuration = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_author" },
        project: {
          id: "proj",
          kind: "standard",
          name: "App",
          gitRemoteUrl: "https://github.com/example/app.git",
        },
      }),
    );
    expect(
      configuration.tools.map((tool) => (typeof tool === "string" ? tool : tool.name)),
    ).toEqual(expect.arrayContaining(["sa_claim_pr", "sa_review_reply"]));
    await harness.lifecycle.dispose();
  });

  it("keeps the reply tool for an executor task holding a review ticket when no claim tool is offered", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: { role: "executor", repos: JSON.stringify([{ repo: "example/app" }]) },
    });
    await createPlugin({ executors: () => [fakeExecutor("mac", [], [])] })(bb);
    const configuration = await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: "thr_author" },
        project: { id: "proj", kind: "standard", name: "Folder", gitRemoteUrl: null },
        pluginMetadata: {
          claims: [{ repo: "example/app", number: 7, branch: "feature/7", claimedAt: 1 }],
          "release.example/app#7": {
            head: "a".repeat(40),
            attemptId: "7d0b8f1e-2c3a-4b5c-8d6e-9f0a1b2c3d4e",
          },
        },
      }),
    );
    expect(
      configuration.tools.map((tool) => (typeof tool === "string" ? tool : tool.name)),
    ).toEqual(["sa_review_reply"]);
    await harness.lifecycle.dispose();
  });

  it("does not run a pass on a server in the executor role", async () => {
    const { harness, calls } = await setup({ role: "executor" });
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    expect(calls).toEqual([]);
    await harness.lifecycle.dispose();
  });

  it("runs no pass, not even the startup one, until the server is set to control", async () => {
    const calls: ServerId[] = [];
    const { bb, harness } = createFakePluginHost({ pluginId: "1ma-superagent" });
    await createPlugin({ executors: () => [fakeExecutor("mac", ["thr_mac"], calls)] })(bb);
    const startup = harness.behavior.runService(STARTUP_SERVICE_NAME);
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    await harness.behavior.emitThreadEvent("thread.created", {
      thread: makeThreadResponse({ id: "thr_mac" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual([]);
    expect(await harness.behavior.callRpc("work.v1.list", {})).toMatchObject({
      works: [],
      servers: [],
    });
    startup.controller.abort();
    await startup.done;
    await harness.lifecycle.dispose();
  });

  it("does not run the scheduled pass when watching is turned off", async () => {
    const { harness, calls } = await setup({ passEnabled: false });
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    expect(calls).toEqual([]);
    await harness.lifecycle.dispose();
  });

  it.each<Record<string, string | boolean>>([{ passEnabled: false }, { role: "executor" }])(
    "records nothing a pass observed once %j was set while it read the servers",
    async (change) => {
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = () => {};
      const reached = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const { bb, harness } = createFakePluginHost({
        pluginId: "1ma-superagent",
        settings: { role: "control" },
      });
      await createPlugin({
        executors: () => [
          makeExecutor("mac", {
            async snapshot() {
              entered();
              await held;
              return snapshot([threadSummary({ threadId: "thr_mac" })]);
            },
          }),
        ],
      })(bb);
      const pass = harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
      await reached;
      await harness.behavior.setSettings(change);
      release();
      await pass;
      expect(await harness.behavior.callRpc("work.v1.list", {})).toMatchObject({
        works: [],
        servers: [],
      });
      await harness.lifecycle.dispose();
    },
  );

  it("keeps the pull peer when the peer's records refuse its name to this server", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: { role: "control", linuxServerUrl: "http://192.0.2.10:38886" },
    });
    const built: Array<{ local: ServerId; ids: ServerId[] }> = [];
    await createPlugin({
      executors: (config, host, localName, db) => {
        const ids = defaultExecutors(config, host, localName, db).map((one) => one.serverId);
        built.push({ local: localName, ids });
        return [fakeExecutor("mac", ["thr_mac"], []), fakeExecutor("linux", ["thr_linux"], [])];
      },
    })(bb);
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    await harness.behavior.setSettings({ serverName: "linux" });
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    expect(built.at(-1)).toEqual({ local: "mac", ids: ["mac", "linux"] });
    await harness.lifecycle.dispose();
  });

  it("withdraws on a rename only the cards whose question the new name changes", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: { role: "control" },
    });
    await createPlugin({ executors: () => [fakeExecutor("mac", [], [])] })(bb);
    const db = bb.storage.database();
    db.prepare(
      `INSERT INTO pr_links (repo, number, head_ref, head_sha, pr_state, pr_updated_at, conflict_chat, observed_at)
       VALUES ('example/app', 1, 'b', 'h', 'open', 1, 'mac:thr_a,mac:thr_b', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO questions (id, key, kind, subject, expected_version, card, priority, state, created_at)
       VALUES ('q_conflict', 'k1', 'pr_conflict', 'example/app#1', 'open|none|:|mac:thr_a,mac:thr_b', '{}', 1, 'queued', 1),
              ('q_result', 'report:thr_a', 'task_result', 'mac:thr_a', '1', '{}', 1, 'queued', 1)`,
    ).run();
    await harness.behavior.setSettings({ serverName: "west" });
    expect(db.prepare("SELECT id, state FROM questions ORDER BY id").all()).toEqual([
      { id: "q_conflict", state: "stale" },
      { id: "q_result", state: "queued" },
    ]);
    await harness.lifecycle.dispose();
  });

  it("withdraws the outdated cards of a rename at start and finishes starting", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: { role: "control", serverName: "west", mainBotThreadId: "thr_bot" },
    });
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS);
    db.prepare(
      `INSERT INTO pr_links (repo, number, head_ref, head_sha, pr_state, pr_updated_at, conflict_chat, observed_at)
       VALUES ('example/app', 1, 'b', 'h', 'open', 1, 'mac:thr_a,mac:thr_b', 1)`,
    ).run();
    db.prepare(
      `INSERT INTO actions (id, kind, params, server_id, attempt, state, bot_thread_id, created_at, updated_at)
       VALUES ('act_1', 'spawn_thread', ?, 'mac', 1, 'proposed', 'thr_bot', 1, 1)`,
    ).run(
      JSON.stringify({
        projectId: "proj_app",
        providerId: "claude-code",
        model: "claude-opus-5-5",
        prompt: "Fix the flaky test.",
        title: "Fix the flaky test",
      }),
    );
    db.prepare(
      `INSERT INTO questions (id, key, kind, subject, expected_version, card, priority, state, created_at)
       VALUES ('q_conflict', 'k1', 'pr_conflict', 'example/app#1', 'open|none|:|mac:thr_a,mac:thr_b', '{}', 1, 'queued', 1),
              ('q_start', 'start_chat:act_1', 'start_chat', 'act_1', 'proposed', '{}', 1, 'queued', 1)`,
    ).run();
    await createPlugin({ executors: () => [fakeExecutor("west", [], [])] })(bb);
    expect(db.prepare("SELECT name FROM local_server").get()).toEqual({ name: "west" });
    expect(db.prepare("SELECT id, state FROM questions ORDER BY id").all()).toEqual([
      { id: "q_conflict", state: "stale" },
      { id: "q_start", state: "queued" },
    ]);
    await harness.lifecycle.dispose();
  });

  it("reads only the local server when a local chat finishes a turn", async () => {
    const { harness, calls } = await setup();
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_mac" }),
      lastAssistantText: null,
    });
    await harness.behavior.callRpc("work.v1.waiting", null);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls).toEqual(["mac"]);
    await harness.lifecycle.dispose();
  });

  it("refuses an unknown work id with not_found", async () => {
    const { harness } = await setup();
    await expect(
      harness.behavior.callRpc("work.v1.get", { workId: "work_none" }),
    ).rejects.toMatchObject({
      code: "not_found",
    });
    await harness.lifecycle.dispose();
  });
});

describe("default executors", () => {
  it("watches this server through the SDK and marks an unreachable second server as not seen", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: { role: "control", linuxServerUrl: "http://127.0.0.1:9" },
      sdk: {
        threads: { list: async () => [makeThreadResponse({ id: "thr_local" })] },
        environments: { list: async () => [] },
        projects: { list: async () => [] },
      },
    });
    await createPlugin()(bb);
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    const result = await harness.behavior.callRpc("work.v1.list", {});
    expect(result).toMatchObject({
      works: [
        expect.objectContaining({
          source: { kind: "owner-chat", serverId: "mac", threadId: "thr_local" },
        }),
      ],
      servers: [
        expect.objectContaining({ id: "linux", completeness: "failed", lastSeenAt: null }),
        expect.objectContaining({ id: "mac", completeness: "complete" }),
      ],
    });
    await harness.lifecycle.dispose();
  });
});

type EventRow = Awaited<ReturnType<PluginBbSdk["threads"]["events"]["list"]>>[number];

function message(seq: number, text: string, initiator: "user" | "agent" | "system"): EventRow {
  return {
    id: `event-${seq}`,
    seq,
    createdAt: seq,
    threadId: "thr_bot",
    scope: { kind: "thread" },
    type: "client/turn/requested",
    data: {
      direction: "outbound",
      execution: {
        model: "test",
        permissionMode: "auto",
        reasoningLevel: "default",
        serviceTier: "default",
        source: "client/turn/requested",
      },
      initiator,
      input: [{ type: "text", text, mentions: [] }],
      request: { method: "turn/start", params: {} },
      requestId: `request-${seq}`,
      senderThreadId: null,
      source: "tell",
      target: { kind: "new-turn" },
    },
  };
}

it("reads the pinned owner's language once for new questions and keeps open cards in their original language", async () => {
  let reads = 0;
  let messages = [
    message(3, "The child thread finished", "system"),
    message(2, "Свяжи PR с этим тредом", "user"),
    message(1, "Use this thread", "user"),
  ];
  const { bb, harness } = createFakePluginHost({
    pluginId: "1ma-superagent",
    settings: {
      role: "control",
      mainBotThreadId: "thr_bot",
      repos: JSON.stringify([{ repo: "example/app", accounts: { mac: ["bot"] } }]),
    },
    sdk: {
      threads: {
        events: {
          list: async ({ threadId, types, order }) => {
            expect(threadId).toBe("thr_bot");
            expect(types).toContain("client/turn/requested");
            expect(order).toBe("desc");
            reads++;
            return messages;
          },
        },
      },
    },
  });
  await createPlugin({
    executors: () => [makeExecutor("mac", { snapshot: async () => snapshot([]) })],
    gh: () => async () => ({ status: "error", message: "offline" }),
  })(bb);
  const pass = () => harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
  await pass();
  expect(reads).toBe(0);

  const db = bb.storage.database();
  const prs = new PrStore(db);
  const questions = new QuestionStore(db);
  const record = (number: number, hint: string | null) =>
    prs.record(
      {
        repo: "example/app",
        number,
        state: "open",
        author: "bot",
        headRepo: "example/app",
        headRef: "feature/x",
        headSha: "abc",
        draft: false,
        baseRef: "main",
        createdAt: 0,
        updatedAt: 1,
      },
      { kind: "none", problem: "the claim is older than the pull request" },
      hint,
      Date.now() - 11 * 60_000,
    );
  record(1, "mac:thr_one");
  record(2, "mac:thr_two");
  record(3, null);
  await pass();
  expect(harness.inspection.pendingInteractions[0]?.title).toBe("PR без заявки: example/app#1");
  expect(questions.waiting().map(({ card }) => card.language)).toEqual(["ru", "ru"]);
  expect(questions.waiting()[0]?.card.observed).toContain("заявка старше PR");
  expect(reads).toBe(1);
  expect(
    await harness.behavior.callRpc("work.v1.pullRequests", { unlinkedOnly: true }),
  ).toMatchObject({
    pullRequests: expect.arrayContaining([expect.objectContaining({ number: 3 })]),
  });

  messages = [
    message(5, "Результат из другого треда", "agent"),
    message(4, "Switch to English please", "user"),
    ...messages,
  ];
  record(4, "mac:thr_four");
  await pass();
  expect(reads).toBe(2);
  expect(harness.inspection.pendingInteractions[0]?.title).toBe("PR без заявки: example/app#1");
  expect(questions.waiting().at(-1)?.card.title).toBe("PR without a claim: example/app#4");
  await pass();
  expect(reads).toBe(2);
  await harness.lifecycle.dispose();
});

describe("a pass whose train journal read throws", () => {
  it.each([
    {
      messages: [],
      start: "Start a task on linux?",
      notice: "Two tasks found for one attempt",
    },
    {
      messages: [message(1, "Запусти ещё один тред", "user")],
      start: "Запустить задачу на linux?",
      notice: "Найдены две задачи одной попытки",
    },
  ])("still shows the questions the pass raised ($start)", async ({ messages, start, notice }) => {
    const BOT = "thr_bot";
    const labels: unknown[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: {
        role: "control",
        mainBotThreadId: BOT,
        mainCheckEnabled: true,
        repos: JSON.stringify([{ repo: "example/app" }]),
      },
      sdk: {
        threads: { events: { list: async () => messages } },
        projects: {
          get: async () => ({ id: "proj_bot", gitRemoteUrl: "https://github.com/example/bot.git" }),
        },
      },
    });
    await createPlugin({
      executors: () => [
        makeExecutor("mac", { snapshot: async () => snapshot([]) }),
        makeExecutor("linux", {
          snapshot: async () => snapshot([]),
          projectRemote: async () => "https://github.com/example/app.git",
          spawn: async (request) => {
            labels.push(request.label);
            throw new TypeError("fetch failed: other side closed");
          },
          findSpawned: async () =>
            ["thr_one", "thr_two"].map((threadId) => ({
              threadId,
              metadata: { spawn: labels[0] },
              projectId: "proj_app",
              createdAt: Date.now(),
              status: "idle",
              queuedWork: "none",
            })),
        }),
      ],
      gh: () => async () => ({ status: "error", message: "unused" }),
      readJournal: () => async () => {
        throw new Error("host RPC rejected");
      },
    })(bb);
    const prompt = "Keep this wording,  дословно.\n";
    await harness.behavior.callAgentTool(
      "sa_start_chat",
      {
        server: "linux",
        projectId: "proj_app",
        providerId: "claude-code",
        model: "m",
        prompt,
      },
      { threadId: BOT, projectId: "proj_bot" },
    );
    const [card] = harness.inspection.pendingInteractions;
    if (card === undefined) throw new Error("no start card");
    expect(card.title).toBe(start);
    expect(card.payload).toMatchObject({ quote: prompt });
    await answerCard(harness, card, "start");
    const deadline = Date.now() + 5_000;
    const ambiguous = () =>
      harness.inspection.pendingInteractions.find((pending) => pending.title === notice);
    while (ambiguous() === undefined && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ambiguous()).toBeDefined();
    await harness.lifecycle.dispose();
  });
});

describe("relay", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  const TOKEN = "k".repeat(40);
  const sdk = {
    threads: { list: async () => [makeThreadResponse({ id: "thr_local" })] },
    environments: { list: async () => [] },
    projects: { list: async () => [] },
  };
  const exchange = (token: string) => ({
    protocol: 1,
    server: "mac",
    token,
    control: null,
    snapshot: {
      observedAt: 1,
      completeness: "complete",
      items: { threads: [], environments: [], projects: [] },
    },
    metadata: { read: [], rows: [] },
    dirty: [],
    models: [],
    waits: [],
    acks: [],
  });
  const start = async (
    settings: Record<string, string | boolean>,
    list: () => Promise<unknown[]> = sdk.threads.list,
  ) => {
    const fetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response("no", { status: 503 }),
    );
    const globalFetch = vi.spyOn(globalThis, "fetch");
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings,
      sdk: { ...sdk, threads: { list: list as typeof sdk.threads.list } },
    });
    await createPlugin({ fetch: fetch as typeof globalThis.fetch })(bb);
    return { harness, fetch, globalFetch };
  };

  it("makes no request to the pull URL on a relay control and shows a peer that never called", async () => {
    const { harness, globalFetch } = await start({
      role: "control",
      serverName: "linux",
      peerTransport: "relay",
      linuxServerUrl: "http://127.0.0.1:9",
      relayPeers: JSON.stringify({ mac: TOKEN, linux: "j".repeat(40) }),
    });
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    expect(globalFetch).not.toHaveBeenCalled();
    expect(await harness.behavior.callRpc("work.v1.list", {})).toMatchObject({
      servers: [
        expect.objectContaining({ id: "linux", completeness: "complete" }),
        expect.objectContaining({
          id: "mac",
          completeness: "failed",
          lastError: "never called in",
        }),
      ],
      settingsProblems: [
        "Pull peer URL is ignored while the peer transport is relay.",
        "Relay peer linux is ignored: it is this server's own name.",
      ],
    });
    expect(await harness.behavior.callRpc("relay.v1.exchange", exchange("x".repeat(40)))).toEqual({
      ok: false,
      refusal: "unauthorized",
    });
    expect(
      await harness.behavior.callRpc("relay.v1.exchange", {
        ...exchange("j".repeat(40)),
        server: "linux",
      }),
    ).toEqual({ ok: false, refusal: "unauthorized" });
    expect(await harness.behavior.callRpc("relay.v1.exchange", exchange(TOKEN))).toMatchObject({
      ok: true,
    });
    await harness.lifecycle.dispose();
  });

  it("makes no request once the last peer is removed while the pull URL stays", async () => {
    const { harness, globalFetch } = await start({
      role: "control",
      serverName: "linux",
      peerServerName: "mac",
      peerTransport: "relay",
      linuxServerUrl: "http://127.0.0.1:9",
      relayPeers: JSON.stringify({ mac: TOKEN }),
    });
    await harness.behavior.setSettings({ relayPeers: "{}" });
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    expect(globalFetch).not.toHaveBeenCalled();
    const listed = (await harness.behavior.callRpc("work.v1.list", {})) as {
      servers: { id: string }[];
    };
    expect(listed.servers.map((server) => server.id)).toEqual(["linux"]);
    await harness.lifecycle.dispose();
  });

  it("stops an exchange whose settings change while it lists this server's tasks", async () => {
    let listing = () => {};
    let release = () => {};
    const listed = new Promise<void>((resolve) => {
      listing = resolve;
    });
    let held = false;
    const caller = await start(
      {
        role: "executor",
        serverName: "mac",
        peerTransport: "relay",
        controlServerUrl: "http://192.0.2.10:38886",
        controlToken: TOKEN,
      },
      async () => {
        if (held) {
          listing();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
        return [makeThreadResponse({ id: "thr_local" })];
      },
    );
    held = true;
    const running = caller.harness.behavior.runSchedule(RELAY_SCHEDULE_NAME);
    await listed;
    await caller.harness.behavior.setSettings({ role: "control" });
    release();
    await running;
    expect(caller.fetch).not.toHaveBeenCalled();
    await caller.harness.lifecycle.dispose();
  });

  it("refuses an exchange on a server that is not a relay control", async () => {
    for (const settings of <Record<string, string | boolean>[]>[
      { role: "control", serverName: "linux" },
      {
        role: "executor",
        serverName: "linux",
        peerTransport: "relay",
        controlServerUrl: "http://192.0.2.10:38886",
        controlToken: TOKEN,
      },
    ]) {
      const { harness } = await start(settings);
      expect(await harness.behavior.callRpc("relay.v1.exchange", exchange(TOKEN))).toEqual({
        ok: false,
        refusal: "not_relay",
      });
      await harness.lifecycle.dispose();
    }
  });

  it("calls the control every minute only as a relay executor", async () => {
    const caller = await start({
      role: "executor",
      serverName: "mac",
      peerTransport: "relay",
      controlServerUrl: "http://192.0.2.10:38886/",
      controlToken: TOKEN,
    });
    await caller.harness.behavior.runSchedule(RELAY_SCHEDULE_NAME);
    expect(caller.fetch).toHaveBeenCalledOnce();
    expect(caller.fetch.mock.calls[0]?.[0]).toBe(
      "http://192.0.2.10:38886/api/v1/plugins/1ma-superagent/rpc/relay.v1.exchange",
    );
    await caller.harness.lifecycle.dispose();
    for (const settings of <Record<string, string | boolean>[]>[
      {
        role: "executor",
        serverName: "mac",
        controlServerUrl: "http://192.0.2.10:38886",
        controlToken: TOKEN,
      },
      {
        role: "control",
        serverName: "mac",
        peerTransport: "relay",
        relayPeers: JSON.stringify({ x: TOKEN }),
      },
    ]) {
      const other = await start(settings);
      await other.harness.behavior.runSchedule(RELAY_SCHEDULE_NAME);
      expect(other.fetch).not.toHaveBeenCalled();
      await other.harness.lifecycle.dispose();
    }
  });
});
