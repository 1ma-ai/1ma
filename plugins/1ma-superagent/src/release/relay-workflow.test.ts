import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import { PASS_SCHEDULE_NAME, RELAY_SCHEDULE_NAME, createPlugin } from "../../server.js";
import { markDirty } from "../relay/caller.js";
import { createRelayedExecutor } from "../relay/executor.js";
import { fakeExecutor, snapshot } from "../test-helpers.js";
import { reviewMetadata } from "./contract.js";

const TOKEN = "r".repeat(40);
const repo = "example/app";
const head = "b".repeat(40);
let currentHead = head;
const repos = JSON.stringify([{ repo, accounts: { linux: ["bot"] } }]);

const gh = () => async (request: { op: string }) => {
  const pull = {
    number: 1,
    draft: false,
    state: "open",
    created_at: "2020-01-01",
    updated_at: new Date().toISOString(),
    user: { login: "bot" },
    base: { ref: "main", repo: { full_name: repo } },
    head: { ref: "fix", sha: currentHead, repo: { full_name: repo } },
  };
  return {
    status: "ok" as const,
    body: JSON.stringify(request.op === "recentPulls" ? [pull] : pull),
  };
};

// A control "mac" that reads "linux" only through linux's calls; the author task is "thr_author".
async function twoServers(options: { listed?: boolean; authorProject?: string } = {}) {
  currentHead = head;
  const listed = options.listed ?? true;
  const state = { deleted: false, projectGone: false };
  const authorProject = options.authorProject ?? "app";
  const metadata: Record<string, unknown> = {
    claims: [{ repo, number: 1, branch: "fix", claimedAt: Date.now() }],
  };
  const sent: string[] = [];
  const reviewers: Record<string, { review: { attemptId: string } }> = {};
  const prompts = new Map<string, string>();
  const runs = new Map<string, Parameters<PluginBbSdk["threads"]["spawn"]>[0]>();
  const spawn = vi.fn(async (args: Parameters<PluginBbSdk["threads"]["spawn"]>[0]) => {
    const id = "thr_review" + (Object.keys(reviewers).length + 1);
    reviewers[id] = reviewMetadata.parse(args.pluginMetadata);
    runs.set(id, args);
    prompts.set(id, args.prompt ?? "");
    return makeThreadResponse({ id });
  });
  const mac = createFakePluginHost({
    pluginId: "1ma-superagent",
    settings: {
      role: "control",
      serverName: "mac",
      peerTransport: "relay",
      relayPeers: JSON.stringify({ linux: TOKEN }),
      repos,
      excludedRepos: "example/other",
      releaseTargets: JSON.stringify([
        {
          repo,
          id: "app",
          mode: "live",
          repoPath: "/repo",
          ownerPaths: [],
          reviewModels: [{ providerId: "codex", model: "gpt-6.2-sol" }],
        },
      ]),
    },
    experimental_callHostRpc: ({ method }) =>
      method === "prepareReview" ? { path: "/detached", families: [] } : null,
    sdk: {
      system: { config: async () => ({ primaryHostId: "mac" }) },
      projects: {
        list: async () => [{ id: "app", gitRemoteUrl: "https://github.com/" + repo, sources: [] }],
      },
      threads: {
        spawn,
        queuedMessages: {
          list: async ({ threadId }) =>
            prompts.has(threadId)
              ? [
                  {
                    id: "first",
                    waitingOn: { kind: "time" },
                    originPluginId: "1ma-superagent",
                    content: [{ type: "text", text: prompts.get(threadId) }],
                  },
                ]
              : [],
          send: async ({ threadId }) => {
            prompts.delete(threadId);
            return { delivery: "sent" };
          },
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            originPluginId: "1ma-superagent",
            providerId: runs.get(threadId)?.providerId,
          }),
        defaultExecutionOptions: async ({ threadId }) => {
          const run = runs.get(threadId);
          return run?.model === undefined
            ? null
            : {
                model: run.model,
                reasoningLevel: run.reasoningLevel ?? "medium",
                permissionMode: "auto" as const,
                serviceTier: "default",
                source: "client/thread/start" as const,
              };
        },
        events: {
          list: async ({ threadId }) => {
            const run = runs.get(threadId);
            return (
              run?.model === undefined
                ? []
                : [
                    {
                      id: `${threadId}:0`,
                      seq: 0,
                      type: "client/turn/requested",
                      data: {
                        execution: { model: run.model, reasoningLevel: run.reasoningLevel ?? "" },
                      },
                    },
                  ]
            ) as never;
          },
        },
        getPluginMetadata: async ({ threadId }) => reviewers[threadId],
        delete: async ({ threadId }) => ({ ok: true, threadId }),
      },
    },
  });
  await createPlugin({
    gh,
    executors: (_config, _bb, _local, db) => [
      fakeExecutor("mac", {
        snapshot: async () => snapshot([]),
        findSpawned: async () =>
          Object.entries(reviewers).map(([threadId, review]) => ({
            threadId,
            metadata: review,
            projectId: "app",
            createdAt: 1,
            status: "idle",
            queuedWork: "none",
          })),
      }),
      createRelayedExecutor(db, "linux"),
    ],
  })(mac.bb);

  const linux = createFakePluginHost({
    pluginId: "1ma-superagent",
    settings: {
      role: "executor",
      serverName: "linux",
      peerTransport: "relay",
      controlServerUrl: "http://mac.test",
      controlToken: TOKEN,
      repos,
    },
    sdk: {
      projects: {
        list: async () =>
          [
            { id: "app", gitRemoteUrl: "https://github.com/" + repo },
            { id: "other", gitRemoteUrl: "https://github.com/example/other" },
          ].filter((project) => !(state.projectGone && project.id === "app")),
        get: async () => ({ gitRemoteUrl: "https://github.com/" + repo }),
      },
      environments: { list: async () => [] },
      threads: {
        list: async () =>
          listed
            ? [
                {
                  ...makeThreadResponse({ id: "thr_author", projectId: authorProject }),
                  queuedWork: "none" as const,
                  hasPendingInteraction: false,
                },
              ]
            : [],
        get: async ({ threadId }) => {
          if (state.deleted) throw Object.assign(new Error("thread not found"), { status: 404 });
          return makeThreadResponse({ id: threadId, projectId: authorProject });
        },
        experimental_listPluginMetadata: async ({ threadIds }) => ({
          threads: threadIds
            .filter((id) => id === "thr_author" && !state.deleted)
            .map((threadId) => ({ threadId, metadata: JSON.parse(JSON.stringify(metadata)) })),
        }),
        getPluginMetadata: async () => metadata,
        updatePluginMetadata: async ({ set, remove }) => {
          Object.assign(metadata, set);
          for (const key of remove ?? []) delete metadata[key];
          return metadata;
        },
        defaultExecutionOptions: async () => ({ model: "claude-opus-5-5" }),
        send: async ({ input }) => {
          const [first] = input;
          sent.push(first?.type === "text" ? first.text : "");
          return { delivery: "queued" };
        },
      },
    },
  });
  await createPlugin({
    gh,
    fetch: async (url, init) => {
      expect(String(url)).toBe(
        "http://mac.test/api/v1/plugins/1ma-superagent/rpc/relay.v1.exchange",
      );
      const result = await mac.harness.behavior.callRpc(
        "relay.v1.exchange",
        JSON.parse(String(init?.body)),
      );
      return Response.json({ ok: true, result });
    },
  })(linux.bb);

  const pass = () => mac.harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
  const exchange = () => linux.harness.behavior.runSchedule(RELAY_SCHEDULE_NAME);
  const messages = () =>
    mac.bb.storage.database().prepare("SELECT state FROM release_messages").all();
  const untilReview = async () => {
    for (let round = 0; round < 4 && spawn.mock.calls.length === 0; round += 1) {
      await exchange();
      await pass();
    }
  };
  const dispose = async () => {
    await mac.harness.lifecycle.dispose();
    await linux.harness.lifecycle.dispose();
  };
  return {
    mac,
    linux,
    metadata,
    state,
    sent,
    spawn,
    pass,
    exchange,
    messages,
    untilReview,
    dispose,
  };
}

it("reviews the pull request of a server that calls in and takes its author's reply", async () => {
  const { mac, linux, metadata, sent, spawn, pass, exchange, messages, untilReview, dispose } =
    await twoServers();
  try {
    await untilReview();
    expect(spawn).toHaveBeenCalledOnce();
    await pass();
    expect(
      await mac.harness.behavior.callAgentTool(
        "sa_review_verdict",
        { blockers: [{ file: "a", line: 1, scenario: "loses data" }] },
        { threadId: "thr_review1", projectId: "app" },
      ),
    ).toBe("ok");
    await pass();
    expect(messages()).toEqual([{ state: "relayed" }]);
    expect(sent).toEqual([]);
    await exchange();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("loses data");
    expect(metadata[`release.${repo}#1`]).toMatchObject({ head });
    await exchange();
    expect(messages()).toEqual([{ state: "sent" }]);
    const configuration = await linux.harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        pluginMetadata: JSON.parse(JSON.stringify(metadata)),
        thread: { id: "thr_author" },
        project: { gitRemoteUrl: "https://github.com/" + repo },
      }),
    );
    expect(configuration.tools.map((tool) => tool.name)).toContain("sa_review_reply");
    expect(
      await linux.harness.behavior.callAgentTool(
        "sa_review_reply",
        { repo, pr: 1, text: "counterexample" },
        { threadId: "thr_author", projectId: "app" },
      ),
    ).toBe("ok");
    expect(linux.bb.storage.database().prepare("SELECT thread_id FROM relay_dirty").all()).toEqual([
      { thread_id: "thr_author" },
    ]);
    await exchange();
    await pass();
    await pass();
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn.mock.calls.at(-1)?.[0]).toMatchObject({
      prompt: expect.stringContaining("counterexample"),
    });
  } finally {
    await dispose();
  }
});

it("reviews the pull request claimed by a task that the server's listing does not hold", async () => {
  const t = await twoServers({ listed: false });
  try {
    markDirty(t.linux.bb.storage.database(), "thr_author", 1);
    await t.untilReview();
    expect(t.spawn).toHaveBeenCalledOnce();
  } finally {
    await t.dispose();
  }
});

it("reviews nothing for such a task of an excluded project", async () => {
  const t = await twoServers({ listed: false, authorProject: "other" });
  try {
    markDirty(t.linux.bb.storage.database(), "thr_author", 1);
    await t.untilReview();
    expect(t.spawn).not.toHaveBeenCalled();
    expect(
      t.mac.bb.storage
        .database()
        .prepare("SELECT thread_id FROM relay_metadata WHERE metadata IS NOT NULL")
        .all(),
    ).toEqual([{ thread_id: "thr_author" }]);
  } finally {
    await t.dispose();
  }
});

describe("a task that the server's listing does not hold", () => {
  const settle = async (t: Awaited<ReturnType<typeof twoServers>>) => {
    for (let round = 0; round < 3; round += 1) {
      await t.exchange();
      await t.pass();
    }
  };
  const link = (t: Awaited<ReturnType<typeof twoServers>>) =>
    t.mac.bb.storage
      .database()
      .prepare("SELECT delivery_thread_id AS thread FROM pr_links")
      .get() as { thread: string | null };
  const claimants = (t: Awaited<ReturnType<typeof twoServers>>) =>
    t.mac.bb.storage.database().prepare("SELECT thread_id FROM pr_claimants").all();

  it("loses its link and starts no review for the next head once it withdraws its claim", async () => {
    const t = await twoServers({ listed: false });
    try {
      markDirty(t.linux.bb.storage.database(), "thr_author", 1);
      await t.untilReview();
      expect(t.spawn).toHaveBeenCalledOnce();
      t.metadata["claims"] = [];
      markDirty(t.linux.bb.storage.database(), "thr_author", 2);
      currentHead = "c".repeat(40);
      await settle(t);
      expect(t.spawn).toHaveBeenCalledOnce();
      expect(claimants(t)).toEqual([]);
      expect(link(t)).toEqual({ thread: null });
    } finally {
      await t.dispose();
    }
  });

  it.each([false, true])(
    "loses its link and starts no review for the next head once it is deleted (its project too: %s)",
    async (projectGone) => {
      const t = await twoServers({ listed: false });
      try {
        markDirty(t.linux.bb.storage.database(), "thr_author", 1);
        await t.untilReview();
        expect(t.spawn).toHaveBeenCalledOnce();
        t.state.deleted = true;
        t.state.projectGone = projectGone;
        await settle(t);
        expect(link(t)).toEqual({ thread: null });
        currentHead = "c".repeat(40);
        await settle(t);
        expect(t.spawn).toHaveBeenCalledOnce();
        expect(claimants(t)).toEqual([]);
        expect(link(t)).toEqual({ thread: null });
      } finally {
        await t.dispose();
      }
    },
  );

  // As after a switch from pull: the claim and its link are known, but this control never read the
  // thread through calls before it went, or read only its absence.
  it.each(["no row", "an absent read"])(
    "loses its link and starts no review for the next head once it is deleted with its project, its server having sent %s",
    async (sent) => {
      const t = await twoServers({ listed: false });
      try {
        markDirty(t.linux.bb.storage.database(), "thr_author", 1);
        await t.untilReview();
        expect(t.spawn).toHaveBeenCalledOnce();
        t.state.deleted = true;
        t.state.projectGone = true;
        if (sent === "an absent read") {
          markDirty(t.linux.bb.storage.database(), "thr_author", 2);
          await t.exchange();
        }
        const control = t.mac.bb.storage.database();
        if (sent === "no row") control.prepare(`DELETE FROM relay_metadata`).run();
        else
          control
            .prepare(
              `UPDATE relay_metadata SET project_id = NULL, provider_id = NULL, model = NULL`,
            )
            .run();
        expect(claimants(t)).toEqual([{ thread_id: "thr_author" }]);
        await settle(t);
        expect(claimants(t)).toEqual([]);
        expect(link(t)).toEqual({ thread: null });
        currentHead = "c".repeat(40);
        await settle(t);
        expect(t.spawn).toHaveBeenCalledOnce();
      } finally {
        await t.dispose();
      }
    },
  );

  it("is reviewed when its server is removed and added again a month after its claim arrived", async () => {
    const t = await twoServers({ listed: false });
    try {
      markDirty(t.linux.bb.storage.database(), "thr_author", 1);
      await t.exchange();
      await t.exchange();
      expect(t.linux.bb.storage.database().prepare("SELECT * FROM relay_dirty").all()).toEqual([]);
      await t.mac.harness.behavior.setSettings({ relayPeers: "{}" });
      // A month away: the first exchange back drops what the control kept of the thread.
      t.mac.bb.storage
        .database()
        .prepare(`UPDATE relay_metadata SET read_at = read_at - ?`)
        .run(32 * 24 * 60 * 60_000);
      await t.mac.harness.behavior.setSettings({ relayPeers: JSON.stringify({ linux: TOKEN }) });
      await t.untilReview();
      expect(t.spawn).toHaveBeenCalledOnce();
    } finally {
      await t.dispose();
    }
  });
});
