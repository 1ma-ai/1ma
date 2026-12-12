import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { expect, it } from "vitest";
import { incidentStrings, strings } from "../../strings.js";
import { createPlugin, PASS_SCHEDULE_NAME } from "../../server.js";
import { fakeExecutor, snapshot } from "../test-helpers.js";
import { INCIDENT_TOOLS } from "./agent-tools.js";
import { ReleaseStore } from "./store.js";

const REPO = "example/app";
const REMOTE = "https://github.com/example/app.git";
const COWORKER = "bot_main";
const MEMBER = "thr_cw";

it("starts an incident task through the plugin, gives it only its tools and closes it", async () => {
  type Spawn = Parameters<PluginBbSdk["threads"]["spawn"]>[0];
  const metadata = new Map<string, Spawn["pluginMetadata"]>();
  const waiting = new Set<string>();
  const archived: string[] = [];
  const spawns: Spawn[] = [];
  const turns = new Map<string, { model: string; reasoningLevel: string }[]>();
  const { bb, harness } = createFakePluginHost({
    pluginId: "1ma-superagent",
    settings: {
      role: "control",
      repos: JSON.stringify([{ repo: REPO }]),
      releaseTargets: JSON.stringify([
        {
          id: "app",
          repo: REPO,
          repoPath: "/src/app",
          reviewModels: [{ providerId: "codex", model: "gpt-6.2-astra" }],
          mode: "live",
          landing: "github",
          workflow: "ci.yml",
          buildJobs: ["test"],
          installRecord: "/data/record.json",
          deployScript: "scripts/release-linux.mjs",
        },
      ]),
      coworkerId: COWORKER,
      coworkerRepo: REPO,
    },
    experimental_callHostRpc: () => null,
    sdk: {
      system: { config: async () => ({ primaryHostId: "linux" }) },
      // The incident task starts on the newest Opus the provider lists.
      providers: {
        models: async ({ providerId } = {}) =>
          ({
            modelLoadError: null,
            models: (providerId === "claude-code"
              ? ["claude-opus-5-5", "claude-opus-5-6", "opus"]
              : ["gpt-6.3-astra"]
            ).map((id) => ({ id, model: id })),
          }) as never,
      },
      plugins: {
        callRpc: async ({ input }) =>
          (input as { threadId: string }).threadId === MEMBER ? { botId: COWORKER } : null,
      },
      projects: {
        get: async () => ({ id: "proj_app", gitRemoteUrl: REMOTE }),
        list: async () => [{ id: "proj_app", gitRemoteUrl: REMOTE, sources: [] }],
      },
      threads: {
        spawn: async (args) => {
          const id = `thr_inc${spawns.length + 1}`;
          spawns.push(args);
          metadata.set(id, args.pluginMetadata);
          waiting.add(id);
          turns.set(id, []);
          return makeThreadResponse({ id });
        },
        get: async ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            providerId: spawns.find((_, i) => `thr_inc${i + 1}` === threadId)?.providerId,
            originPluginId: "1ma-superagent",
          }),
        queuedMessages: {
          list: async ({ threadId }) => {
            const run = spawns.find((_, i) => `thr_inc${i + 1}` === threadId);
            return waiting.has(threadId) && run
              ? ([
                  {
                    id: "first",
                    updatedAt: 1,
                    model: run.model,
                    reasoningLevel: run.reasoningLevel,
                    waitingOn: { kind: "time" },
                    originPluginId: "1ma-superagent",
                    content: [],
                  },
                ] as never)
              : [];
          },
          update: async ({ threadId, sendAt }) => {
            expect(sendAt).toBeNull();
            waiting.delete(threadId);
            const run = spawns.find((_, i) => `thr_inc${i + 1}` === threadId)!;
            turns.get(threadId)!.push({ model: run.model!, reasoningLevel: run.reasoningLevel! });
            return { queuedMessage: null };
          },
        },
        events: {
          list: async ({ threadId }) =>
            (turns.get(threadId) ?? []).map((execution, seq) => ({
              id: `${threadId}:${seq}`,
              seq,
              type: "client/turn/requested",
              data: { execution },
            })) as never,
        },
        archive: async ({ threadId }) => {
          archived.push(threadId);
          return {} as never;
        },
      },
    },
  });
  await createPlugin({
    executors: () => [
      fakeExecutor("mac", {
        snapshot: async () => snapshot([]),
        findSpawned: async () =>
          [...metadata].map(([threadId, value]) => ({
            threadId,
            metadata: value,
            projectId: "proj_app",
            createdAt: 1,
            status: "idle",
            queuedWork: "none",
          })) as never,
      }),
    ],
    gh: () => async () => ({ status: "error", message: "unused" }),
  })(bb);
  try {
    const db = bb.storage.database();
    const runs = new ReleaseStore(db);
    db.prepare(
      "INSERT INTO release_incidents (target_id, key, kind, detail, at) VALUES ('app', 'stop:a1', 'hold', 'deploy result unknown', 1)",
    ).run();
    const generation = runs.addHold("app", "plugin", "deploy result unknown", "plugin", 1, {
      id: "a1",
      commit: "c".repeat(40),
    });
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    expect(spawns).toHaveLength(1);
    expect(spawns[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-opus-5-6",
      reasoningLevel: "high",
      pluginMetadata: {
        incident: { targetId: "app", stopKey: `hold:${generation}` },
      },
      prompt: expect.stringContaining("Nobody will be asked"),
    });
    expect(waiting.has("thr_inc1")).toBe(false);

    const tools = (
      await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          thread: { id: "thr_inc1" },
          origin: { pluginId: "1ma-superagent" },
          project: { gitRemoteUrl: REMOTE },
          pluginMetadata: metadata.get("thr_inc1"),
        }),
      )
    ).tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
    // The claim tool lets it hand a fix PR to the release train.
    expect(tools.sort()).toEqual([...INCIDENT_TOOLS, "sa_claim_pr"].sort());
    const forged = (
      await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({
          thread: { id: "thr_forged" },
          origin: { pluginId: "1ma-superagent" },
          project: { gitRemoteUrl: REMOTE },
          pluginMetadata: {
            incident: {
              targetId: "app",
              stopKey: "hold:1",
              token: "f".repeat(32),
            },
          },
        }),
      )
    ).tools.map((tool) => (typeof tool === "string" ? tool : tool.name));
    expect(forged).not.toContain("sa_incident_finish");

    const dispatch = (reasoningLevel: string) =>
      harness.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({
          thread: { id: "thr_inc1" },
          requestedExecution: {
            providerId: "claude-code",
            model: "claude-opus-5-6",
            reasoningLevel,
          },
        }),
      );
    db.prepare("UPDATE release_incident_tasks SET resumed = 0").run();
    expect(await dispatch("high")).toMatchObject({
      action: "wait",
      reason: incidentStrings.readingBack,
    });
    db.prepare("UPDATE release_incident_tasks SET resumed = 1").run();
    expect(await dispatch("high")).toEqual({ action: "proceed" });
    expect(await dispatch("medium")).toEqual({
      action: "reject",
      message: incidentStrings.runsOnlyAs("claude-code", "claude-opus-5-6"),
    });

    const at = { threadId: "thr_inc1", projectId: "proj_app" };
    const status = JSON.parse(
      String(await harness.behavior.callAgentTool("sa_release_status", {}, at)),
    );
    expect(status).toMatchObject({ id: "app", holds: [{ cause: "plugin" }] });
    expect(status.waiting).toContain("thr_inc1 is working on it");
    expect(await harness.behavior.callAgentTool("sa_release_stop", {}, at)).toMatchObject({
      isError: true,
    });
    expect(
      await harness.behavior.callAgentTool(
        "sa_incident_finish",
        { outcome: "repaired", summary: "x" },
        { threadId: MEMBER, projectId: "proj_app" },
      ),
    ).toEqual({
      isError: true,
      content: [{ type: "text", text: incidentStrings.notRunning }],
    });
    expect(
      await harness.behavior.callAgentTool(
        "sa_incident_finish",
        {
          outcome: "repaired",
          summary: "the deploy finished; the record was late",
        },
        at,
      ),
    ).toBe(incidentStrings.closed("repaired"));
    expect(runs.holds("app")).toEqual([]);
    expect(archived).toEqual(["thr_inc1"]);
    expect(await harness.behavior.callAgentTool("sa_release_status", {}, at)).toEqual({
      isError: true,
      content: [{ type: "text", text: strings.notCoworker }],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});
