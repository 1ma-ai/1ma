import {
  createFakePluginHost,
  makeThreadResponse,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { reviewMetadata } from "./contract.js";
import { strings } from "../../strings.js";
import { expect, it, vi } from "vitest";
import { createPlugin, PASS_SCHEDULE_NAME } from "../../server.js";
import { fakeExecutor, snapshot, threadSummary } from "../test-helpers.js";
import { createRemoteHttpExecutor } from "../executors/remote-http.js";

it.each([
  { label: "legacy names", control: "", local: "mac", peer: "linux" },
  { label: "configured names", control: "studio", local: "studio", peer: "box" },
])(
  "delivers a verdict after the author's server reconnects and consumes its metadata reply once ($label)",
  async ({ control, local, peer }) => {
    const repo = "example/app",
      head = "b".repeat(40);
    const repos = JSON.stringify([{ repo, accounts: { [peer]: ["bot"] } }]);
    const metadata: Record<string, unknown> = {
      claims: [{ repo, number: 1, branch: "fix", claimedAt: Date.now() }],
    };
    const gh = () => async (request: { op: string }) => {
      const pull = {
        number: 1,
        draft: false,
        state: "open",
        created_at: "2020-01-01",
        updated_at: new Date().toISOString(),
        user: { login: "bot" },
        base: { ref: "main", repo: { full_name: repo } },
        head: { ref: "fix", sha: head, repo: { full_name: repo } },
      };
      return {
        status: "ok" as const,
        body: JSON.stringify(request.op === "recentPulls" ? [pull] : pull),
      };
    };
    const linux = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: { repos, serverName: peer },
      sdk: {
        projects: { get: async () => ({ gitRemoteUrl: "https://github.com/" + repo }) },
        threads: {
          getPluginMetadata: async () => metadata,
          updatePluginMetadata: async ({ set }) => Object.assign(metadata, set),
        },
      },
    });
    await createPlugin({ gh })(linux.bb);
    let offline = true;
    const sent: string[] = [];
    const remote = createRemoteHttpExecutor({
      baseUrl: "http://linux.test",
      serverId: peer,
      fetch: async (url, init) => {
        if (offline) throw Error("offline");
        const body = JSON.parse(init.body ?? "{}");
        if (url.endsWith("/plugin-metadata")) {
          Object.assign(metadata, body.set);
          return Response.json(metadata);
        }
        sent.push(body.input[0].text);
        return Response.json({ delivery: "queued" });
      },
    });
    const reviewers: Record<string, { review: { attemptId: string } }> = {};
    let deleteUnavailable = true;
    const deleted: string[] = [];
    const removed: string[] = [];
    const prompts = new Map<string, string>();
    const dispatched: string[] = [];
    const runs = new Map<string, Parameters<PluginBbSdk["threads"]["spawn"]>[0]>();
    const turns = new Map<string, { model: string; reasoningLevel: string }[]>();
    const spawn = vi.fn(async (args: Parameters<PluginBbSdk["threads"]["spawn"]>[0]) => {
      const id = "thr_review" + (Object.keys(reviewers).length + 1);
      reviewers[id] = reviewMetadata.parse(args.pluginMetadata);
      runs.set(id, args);
      turns.set(id, [{ model: args.model ?? "", reasoningLevel: args.reasoningLevel ?? "" }]);
      prompts.set(id, args.prompt ?? "");
      if (id === "thr_review1") throw Error("response lost");
      return makeThreadResponse({ id });
    });
    const mac = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: {
        role: "control",
        serverName: control,
        repos,
        releaseTargets: JSON.stringify([
          {
            repo,
            id: "app",
            mode: "live",
            repoPath: "/repo",
            ownerPaths: [],
            reviewModels: [
              { providerId: "codex", model: "sol" },
              {
                providerId: "acp-opencode",
                model: "opencode-go/deepseek-v4.1-flash",
                reasoningLevel: "high",
              },
            ],
          },
        ]),
      },
      experimental_callHostRpc: ({ method, input }) => {
        if (method === "prepareReview") return { path: "/detached", families: [] };
        if (method === "removeReview") removed.push(JSON.stringify(input));
        return null;
      },
      sdk: {
        system: { config: async () => ({ primaryHostId: "mac" }) },
        // The reviewer named by family runs on the newest Sol the provider lists.
        providers: {
          models: async () =>
            ({
              modelLoadError: null,
              models: ["gpt-6.1-sol", "gpt-6.2-sol", "gpt-6.3-astra"].map((id) => ({
                id,
                model: id,
              })),
            }) as never,
        },
        projects: {
          list: async () => [
            { id: "app", gitRemoteUrl: "https://github.com/" + repo, sources: [] },
          ],
        },
        threads: {
          spawn,
          queuedMessages: {
            list: async ({ threadId }) =>
              prompts.has(threadId)
                ? [
                    {
                      id: "first",
                      updatedAt: 1,
                      waitingOn: { kind: "time" },
                      originPluginId: "1ma-superagent",
                      content: [{ type: "text", text: prompts.get(threadId) }],
                    },
                  ]
                : [],
            update: async ({ threadId, queuedMessageId, expectedUpdatedAt, sendAt }) => {
              expect({ queuedMessageId, expectedUpdatedAt, sendAt }).toEqual({
                queuedMessageId: "first",
                expectedUpdatedAt: 1,
                sendAt: null,
              });
              dispatched.push(threadId);
              prompts.delete(threadId);
              return { queuedMessage: null };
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
            list: async ({ threadId, afterSeq }) =>
              (turns.get(threadId) ?? [])
                .map((execution, seq) => ({
                  id: `${threadId}:${seq}`,
                  seq,
                  type: "client/turn/requested",
                  data: { execution },
                }))
                .filter((row) => afterSeq === undefined || row.seq > Number(afterSeq)) as never,
          },
          getPluginMetadata: async ({ threadId }) => reviewers[threadId],
          delete: async ({ threadId, childThreadsConfirmed }) => {
            if (!childThreadsConfirmed) throw Error("child_threads_confirmation_required");
            if (deleteUnavailable) throw Error("offline");
            deleted.push(threadId);
            return { ok: true };
          },
        },
      },
    });
    await createPlugin({
      gh,
      executors: () => [
        fakeExecutor(local, {
          snapshot: async () => snapshot([]),
          findSpawned: async () =>
            Object.entries(reviewers).map(([threadId, metadata]) => ({
              threadId,
              metadata,
              projectId: "app",
              createdAt: 1,
              status: "idle",
              queuedWork: "none",
            })),
        }),
        fakeExecutor(peer, {
          snapshot: async () => snapshot([threadSummary({ threadId: "thr_author" })]),
          readMetadata: async () => ({ rows: [{ threadId: "thr_author", metadata }], unread: [] }),
          send: remote.send,
          reviewTicket: remote.reviewTicket,
        }),
      ],
    })(mac.bb);
    const pass = () => mac.harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    const author = { threadId: "thr_author", projectId: "app" };
    const verdict = () =>
      mac.harness.behavior.callAgentTool(
        "sa_review_verdict",
        { blockers: [{ file: "a", line: 1, scenario: "loses data" }] },
        { threadId: "thr_review1", projectId: "app" },
      );
    try {
      await pass();
      expect(spawn).toHaveBeenCalledOnce();
      expect(dispatched).toEqual(["thr_review1"]);
      const asked = runs.get("thr_review1")!;
      const admit = (
        threadId: string,
        change: Partial<Record<"providerId" | "model" | "reasoningLevel", string>>,
      ) =>
        mac.harness.registrations.hooks["message.dispatch"]!(
          makeMessageDispatchHookContext({
            thread: { id: threadId },
            requestedExecution: {
              providerId: asked.providerId,
              model: asked.model,
              reasoningLevel: "high",
              ...change,
            },
          }),
        );
      expect(await admit("thr_review1", {})).toEqual({ action: "proceed" });
      for (const change of [{ reasoningLevel: "medium" }, { model: "other" }, { providerId: "x" }])
        expect(await admit("thr_review1", change)).toEqual({
          action: "reject",
          message: strings.reviewRunsOnlyAs(asked.providerId!, asked.model!),
        });
      expect(await admit("thr_other", { model: "other" })).toEqual({ action: "proceed" });
      const session = await mac.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          thread: { id: "thr_review1" },
          origin: { pluginId: "1ma-superagent" },
          pluginMetadata: reviewers.thr_review1,
        }),
      );
      expect(session.tools.map((tool) => tool.name)).toContain("sa_review_verdict");
      const db = mac.bb.storage.database();
      db.prepare(
        "INSERT INTO github_limit (id, until, reason, streak, updated_at) VALUES (1, ?, 'primary', 0, 0)",
      ).run(Date.now() + 3_600_000);
      expect(await verdict()).toBe("ok");
      db.prepare("DELETE FROM github_limit").run();
      expect.soft(removed).toHaveLength(1);
      expect(deleted).toEqual([]);
      deleteUnavailable = false;
      await pass();
      expect(deleted).toEqual(["thr_review1"]);
      expect(sent).toHaveLength(0);
      offline = false;
      mac.bb.storage.database().prepare("UPDATE release_messages SET next_at=0").run();
      await pass();
      expect(sent[0]).toContain("loses data");
      expect(await verdict()).toMatchObject({ isError: true });
      const configuration = await linux.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          pluginMetadata: JSON.parse(JSON.stringify(metadata)),
          thread: { id: author.threadId },
          project: { gitRemoteUrl: "https://github.com/" + repo },
        }),
      );
      expect(configuration.tools.map((tool) => tool.name)).toContain("sa_review_reply");
      const dispute = () =>
        linux.harness.behavior.callAgentTool(
          "sa_review_reply",
          { repo, pr: 1, text: "counterexample" },
          author,
        );
      expect(await dispute()).toBe("ok");
      expect(await dispute()).toMatchObject({ isError: true });
      await pass();
      await pass();
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls.map((call) => call[0].reasoningLevel)).toEqual(["high", "high"]);
      expect(spawn.mock.calls.at(-1)?.[0]).toMatchObject({
        providerId: "codex",
        model: "gpt-6.2-sol",
        reasoningLevel: "high",
        prompt: expect.stringContaining("counterexample"),
      });
      const second = () =>
        mac.bb.storage
          .database()
          .prepare("SELECT state FROM release_reviews WHERE thread_id='thr_review2'")
          .get();
      expect(second()).toEqual({ state: "running" });
      // A medium turn whose event the plugin missed is still in the turns bb stored.
      turns.get("thr_review2")!.push({ model: "gpt-6.2-sol", reasoningLevel: "medium" });
      expect(
        await mac.harness.behavior.callAgentTool(
          "sa_review_verdict",
          { blockers: [] },
          { threadId: "thr_review2", projectId: "app" },
        ),
      ).toMatchObject({ isError: true });
      expect(second()).toEqual({ state: "running" });
      // A person's "send now" skips the hook; bb still reports the turn once it dispatched.
      const sentNow = { threadId: "thr_review2", model: "gpt-6.2-sol", reasoningLevel: "medium" };
      await mac.harness.behavior.emitThreadEvent("message.dispatched", { entry: sentNow } as never);
      expect(second()).toEqual({ state: "failed" });
    } finally {
      await mac.harness.lifecycle.dispose();
      await linux.harness.lifecycle.dispose();
    }
  },
);
