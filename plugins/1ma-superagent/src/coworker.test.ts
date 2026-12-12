import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { strings } from "../strings.js";
import { createPlugin, PASS_SCHEDULE_NAME } from "../server.js";
import { DETAIL_TOOL, OVERVIEW_TOOL } from "./bot-tools.js";
import { type CoworkerSource, isCoworkerTask } from "./coworker.js";
import { RELEASE_AGENT_TOOLS } from "./release/agent-tools.js";
import { START_TOOL } from "./start-tool.js";
import { repoPolicy } from "./repos.js";
import { MIGRATIONS } from "./schema.js";
import { fakeExecutor, snapshot } from "./test-helpers.js";

const COWORKER = "bot_main";
const MEMBER = "thr_cw";
const REMOTE = "https://github.com/example/app.git";
const REPOS = JSON.stringify([{ repo: "example/app" }, { repo: "example/private" }]);
const TARGET = {
  id: "app",
  repo: "example/app",
  repoPath: "/src/app",
  reviewModels: [{ providerId: "claude-code", model: "opus" }],
  mode: "shadow",
  verify: ["pnpm", "check"],
};

const TOP = { parentThreadId: null, lifecycleOwnerThreadId: null, originPluginId: null };

function source(change: Partial<CoworkerSource> = {}): CoworkerSource {
  return {
    ownPluginId: "1ma-superagent",
    control: () => true,
    coworkerId: () => COWORKER,
    policy: () => repoPolicy(JSON.parse(REPOS), ["example/private"]),
    botOf: async (threadId) => (threadId === MEMBER ? COWORKER : null),
    thread: async () => TOP,
    projectRemote: async () => REMOTE,
    ...change,
  };
}

const call = (threadId = MEMBER) => ({
  threadId,
  projectId: "proj_app",
  signal: new AbortController().signal,
});

describe("a coworker's task", () => {
  it("is a top-level task the bots plugin names as the coworker's", async () => {
    expect(await isCoworkerTask(source(), call())).toBe(true);
  });

  it.each<[string, Partial<CoworkerSource>, string?]>([
    ["an ordinary task", {}, "thr_other"],
    ["another coworker's task", { botOf: async () => "bot_other" }],
    ["a child task", { thread: async () => ({ ...TOP, parentThreadId: "thr_p" }) }],
    [
      "a continuation another task owns",
      { thread: async () => ({ ...TOP, lifecycleOwnerThreadId: "thr_o" }) },
    ],
    [
      "a task this plugin started and someone handed to the coworker",
      { thread: async () => ({ ...TOP, originPluginId: "1ma-superagent" }) },
    ],
    ["an executor server", { control: () => false }],
    ["no coworker set", { coworkerId: () => null }],
    ["the bots plugin failing", { botOf: async () => Promise.reject(new Error("no bots")) }],
    ["an unreadable task", { thread: async () => Promise.reject(new Error("gone")) }],
    ["an excluded project", { projectRemote: async () => "https://github.com/example/private" }],
  ])("is not %s", async (_name, change, thread) => {
    expect(await isCoworkerTask(source(change), call(thread))).toBe(false);
  });

  it("is not a task the bots plugin does not answer for in time", async () => {
    const hanging = source({ botOf: () => new Promise(() => {}) });
    expect(await isCoworkerTask(hanging, call(), 20)).toBe(false);
  });

  it("is checked on every call, so an assignment or a reassignment counts at once", async () => {
    let bot: string | null = null;
    const changing = source({ botOf: async () => bot });
    expect(await isCoworkerTask(changing, call())).toBe(false);
    bot = COWORKER;
    expect(await isCoworkerTask(changing, call())).toBe(true);
    bot = "bot_other";
    expect(await isCoworkerTask(changing, call())).toBe(false);
  });

  it("is not one when the task is reassigned while its other facts are read", async () => {
    let bot = COWORKER;
    const changing = source({
      botOf: async () => bot,
      projectRemote: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        bot = "bot_other";
        return REMOTE;
      },
    });
    expect(await isCoworkerTask(changing, call())).toBe(false);
  });

  it("is not one when the coworker setting changes during the check", async () => {
    let id = COWORKER;
    const changing = source({
      coworkerId: () => id,
      botOf: async () => {
        id = "bot_next";
        return COWORKER;
      },
    });
    expect(await isCoworkerTask(changing, call())).toBe(false);
  });
});

async function setup(settings: Record<string, string> = {}) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "1ma-superagent",
    settings: {
      role: "control",
      repos: REPOS,
      excludedRepos: "example/private",
      releaseTargets: JSON.stringify([TARGET]),
      coworkerId: COWORKER,
      coworkerRepo: "example/app",
      ...settings,
    },
    sdk: {
      plugins: {
        callRpc: async ({ input }) =>
          (input as { threadId: string }).threadId === MEMBER ? { botId: COWORKER } : null,
      },
      projects: { get: async () => ({ id: "proj_app", gitRemoteUrl: REMOTE }) },
      threads: {
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
      },
    },
  });
  await createPlugin({
    executors: () => [fakeExecutor("mac", { snapshot: async () => snapshot([]) })],
    gh: () => async () => ({ status: "error", message: "unused" }),
  })(bb);
  await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
  return harness;
}

type Harness = Awaited<ReturnType<typeof setup>>;

const offered = async (
  harness: Harness,
  context: Parameters<typeof makePluginAgentConfigurationContext>[0] = {},
) =>
  (
    await harness.behavior.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: MEMBER },
        project: { gitRemoteUrl: REMOTE },
        ...context,
      }),
    )
  ).tools
    .map((tool) => (typeof tool === "string" ? tool : tool.name))
    .filter((name) => !["sa_review_reply", "sa_claim_pr"].includes(name))
    .sort();

const text = (result: unknown) => JSON.stringify(result);

describe("the coworker's release tools", () => {
  it("are offered to every top-level task that could be the coworker's", async () => {
    const harness = await setup();
    const tools = [OVERVIEW_TOOL, DETAIL_TOOL, ...RELEASE_AGENT_TOOLS].sort();
    expect(await offered(harness)).toEqual(tools);
    expect(await offered(harness, { thread: { id: "thr_other" } })).toEqual(tools);
    expect(await offered(harness, { thread: { id: "thr_kid", parentThreadId: MEMBER } })).toEqual(
      [],
    );
    expect(await offered(harness, { origin: { kind: null, pluginId: "1ma-superagent" } })).toEqual(
      [],
    );
    expect(
      await offered(harness, { project: { gitRemoteUrl: "https://github.com/example/private" } }),
    ).toEqual([]);
    await harness.lifecycle.dispose();
  });

  it("are offered to nobody without a complete coworker setting", async () => {
    for (const settings of <Record<string, string>[]>[
      { coworkerId: "" },
      { coworkerRepo: "" },
      { coworkerRepo: "example/x" },
    ]) {
      const harness = await setup(settings);
      expect(await offered(harness)).toEqual([]);
      await harness.lifecycle.dispose();
    }
  });

  it("let the coworker's own task read the work but not start chats on servers", async () => {
    const harness = await setup();
    const at = { threadId: MEMBER, projectId: "proj_app" };
    const refused = { isError: true, content: [{ type: "text", text: strings.notMainBot }] };
    expect(await harness.behavior.callAgentTool(OVERVIEW_TOOL, {}, at)).not.toEqual(refused);
    expect(
      await harness.behavior.callAgentTool(OVERVIEW_TOOL, {}, { ...at, threadId: "thr_other" }),
    ).toEqual(refused);
    expect(
      await harness.behavior.callAgentTool(
        START_TOOL,
        { server: "mac", projectId: "proj_app", providerId: "codex", model: "m", prompt: "go" },
        at,
      ),
    ).toEqual(refused);
    await harness.lifecycle.dispose();
  });

  it("show no repository the deploys its target id made before deploys kept their repository", async () => {
    const github = {
      id: TARGET.id,
      repo: TARGET.repo,
      repoPath: TARGET.repoPath,
      reviewModels: TARGET.reviewModels,
      landing: "github",
      workflow: "ci.yml",
      buildJobs: ["test"],
      installRecord: "/data/record.json",
    };
    let remote = REMOTE;
    const { bb, harness } = createFakePluginHost({
      pluginId: "1ma-superagent",
      settings: {
        role: "control",
        repos: JSON.stringify([{ repo: "example/app" }, { repo: "example/new" }]),
        releaseTargets: JSON.stringify([github]),
        coworkerId: COWORKER,
        coworkerRepo: "example/app",
      },
      sdk: {
        plugins: {
          callRpc: async ({ input }) =>
            (input as { threadId: string }).threadId === MEMBER ? { botId: COWORKER } : null,
        },
        projects: { get: async () => ({ id: "proj_app", gitRemoteUrl: remote }) },
        threads: {
          get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
        },
      },
    });
    // A deploy the previous version wrote, its id's only history, then the upgrade.
    const db = bb.storage.database();
    bb.storage.migrate(db, MIGRATIONS.slice(0, -1));
    const at = Date.now() - 60_000;
    db.prepare(
      `INSERT INTO release_landings (target_id, attempt_id, kind, state, commit_sha, started_at,
         deadline, detail, created_at, ended_at)
       VALUES ('app', 'd1', 'deploy', 'not_run', ?, ?, ?, 'old repo deploy detail', ?, ?)`,
    ).run("c".repeat(40), at, at, at, at);
    await createPlugin({
      executors: () => [fakeExecutor("mac", { snapshot: async () => snapshot([]) })],
      gh: () => async () => ({ status: "error", message: "unused" }),
    })(bb);
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    const outcomes = async () =>
      JSON.stringify(
        await harness.behavior.callAgentTool(
          "sa_release_outcomes",
          { days: 1 },
          { threadId: MEMBER, projectId: "proj_app" },
        ),
      );
    const shows = async (repo: string) => {
      const text = await outcomes();
      expect(text).toContain(repo);
      expect(text).not.toContain("old repo deploy detail");
      expect(text).not.toContain("not_run");
    };
    await shows("example/app");
    await harness.behavior.setSettings({
      releaseTargets: JSON.stringify([{ ...github, repo: "example/new" }]),
      coworkerRepo: "example/new",
    });
    remote = "https://github.com/example/new.git";
    await harness.behavior.runSchedule(PASS_SCHEDULE_NAME);
    await shows("example/new");
    await harness.lifecycle.dispose();
  });

  it("refuse other tasks and act for the coworker's own on its repository's target", async () => {
    const harness = await setup();
    const at = (threadId: string) => ({ threadId, projectId: "proj_app" });
    for (const tool of RELEASE_AGENT_TOOLS)
      expect(await harness.behavior.callAgentTool(tool, {}, at("thr_other"))).toEqual({
        isError: true,
        content: [{ type: "text", text: strings.notCoworker }],
      });
    const before = JSON.parse(
      String(await harness.behavior.callAgentTool("sa_release_status", {}, at(MEMBER))),
    );
    expect(before).toMatchObject({ id: "app", repo: "example/app", holds: [], recentActs: [] });
    expect(
      await harness.behavior.callAgentTool("sa_release_stop", {}, at(MEMBER)),
    ).not.toMatchObject({ isError: true });
    const after = JSON.parse(
      String(await harness.behavior.callAgentTool("sa_release_status", {}, at(MEMBER))),
    );
    expect(after).toMatchObject({
      held: true,
      holds: [{ cause: "person", actor: `coworker:${MEMBER}` }],
      recentActs: [{ actor: `coworker:${MEMBER}`, action: "stop", outcome: "done" }],
    });
    expect(
      text(await harness.behavior.callAgentTool("sa_release_retry", {}, at(MEMBER))),
    ).toContain("not_allowed");
    const outcomes = JSON.parse(
      String(await harness.behavior.callAgentTool("sa_release_outcomes", { days: 1 }, at(MEMBER))),
    );
    expect(outcomes).toMatchObject({
      target: "app",
      repo: "example/app",
      stops: { commands: { "coworker stop": 1 }, openHolds: [{ cause: "person" }] },
    });
    await harness.lifecycle.dispose();
  });
});
