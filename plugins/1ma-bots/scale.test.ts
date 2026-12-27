import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { beforeAll, describe, expect, it } from "vitest";
import { INSTRUCTIONS_MAX, MEMORY_MAX, NAME_MAX, ROLE_MAX } from "./src/limits.js";
import { INSTALLATION_OWNER, MIGRATIONS } from "./src/store.js";
import botsPlugin, {
  AUTO_COMPLETE_SCHEDULE,
  RECONCILE_SERVICE,
  UPKEEP_SCHEDULE,
} from "./server.js";

const BOTS = 1_000;
const CONVERSATIONS = 50_000;
const EACH = CONVERSATIONS / BOTS;
// What bb gives one plugin's instructions; it cuts the rest without a word.
const HOST_INSTRUCTIONS_MAX = 32_768;
const START = Date.parse("2026-11-14T10:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

const botId = (index: number) => `bot_${String(index).padStart(16, "0")}`;
const threadId = (bot: number, index: number) => `thr_${bot}_${index}`;

function setup() {
  const quiet = new Set<string>();
  const calls: string[] = [];
  // What bb's list of all conversations holds, in its order.
  const common: string[] = [];
  // Rows bb steps over to reach the pages of its list asked for by offset.
  const skipped = { rows: 0 };
  const row = (id: string) =>
    makeThreadResponse({
      id,
      status: "idle",
      pinnedAt: null,
      queuedMessageCount: 0,
      updatedAt: quiet.has(id) ? START - 30 * DAY : START,
    });
  const host = createFakePluginHost({
    pluginId: "1ma-bots",
    agentSkillIds: ["1ma-bots", "bot-integrations"],
    settings: { autoCompleteHours: 72 },
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) => {
          calls.push("get");
          return row(threadId);
        },
        list: async (filter) => {
          calls.push("list");
          expect(filter.threadIds?.length ?? 0).toBeLessThanOrEqual(200);
          const offset = filter.offset ?? 0;
          if (filter.threadIds === undefined) skipped.rows += offset;
          const page = common.slice(offset, offset + (filter.limit ?? common.length));
          return (filter.threadIds ?? page).map((id) => ({
            ...row(id),
            hasPendingInteraction: false,
            queuedWork: "none",
          }));
        },
        experimental_listAncestors: async ({ threadIds }) => {
          calls.push("ancestors");
          expect(threadIds.length).toBeLessThanOrEqual(200);
          return { threads: threadIds.map((threadId) => ({ threadId, ancestorIds: [] })) };
        },
        experimental_listDescendants: async ({ threadIds }) => {
          calls.push("descendants");
          expect(threadIds.length).toBeLessThanOrEqual(200);
          return { threads: threadIds.map((threadId) => ({ threadId, descendantIds: [] })) };
        },
        interactions: {
          list: async () => {
            calls.push("interactions");
            return [];
          },
        },
      },
    },
  });
  const db = host.bb.storage.database();
  host.bb.storage.migrate(db, MIGRATIONS);
  // Quotes count twice where bb's agents read the text.
  const longest = (length: number) => '"'.repeat(length);
  db.transaction(() => {
    const appearance = JSON.stringify({ shape: "circle", face: "calm", color: "#7c6cf0" });
    const bot = db.prepare(
      `INSERT INTO bots (owner_id, id, name, role, appearance, instructions, memory, position, created_at, updated_at)
       VALUES ('${INSTALLATION_OWNER}', ?, ?, ?, '${appearance}', ?, ?, ?, 1, 1)`,
    );
    const thread = db.prepare(
      `INSERT INTO bot_threads (owner_id, thread_id, bot_id, position, started_from_bot, completed_at, bound_at)
       VALUES ('${INSTALLATION_OWNER}', ?, ?, ?, 1, NULL, 1)`,
    );
    for (let i = 0; i < BOTS; i += 1) {
      bot.run(
        botId(i),
        longest(NAME_MAX),
        longest(ROLE_MAX),
        "i".repeat(INSTRUCTIONS_MAX),
        "m".repeat(MEMORY_MAX),
        i,
      );
      for (let j = 0; j < EACH; j += 1) thread.run(threadId(i, j), botId(i), j + 1);
    }
  })();
  botsPlugin(host.bb, () => START);
  const sql = { statements: 0 };
  const prepare = db.prepare.bind(db);
  db.prepare = ((source: string) => {
    const statement = prepare(source);
    for (const method of ["run", "get", "all"] as const) {
      const call = statement[method].bind(statement) as (...args: unknown[]) => unknown;
      statement[method] = ((...args: unknown[]) => {
        sql.statements += 1;
        return call(...args);
      }) as never;
    }
    return statement;
  }) as typeof db.prepare;
  const cost = async <T>(run: () => Promise<T>) => {
    sql.statements = 0;
    calls.length = 0;
    const result = await run();
    return { result, sql: sql.statements, calls: calls.length };
  };
  const rpc = (method: string, input: unknown) =>
    cost(async () => JSON.stringify(await host.harness.behavior.callRpc(method, input)));
  return { harness: host.harness, db, quiet, calls, common, skipped, cost, rpc };
}

describe("1000 bots and 50 000 conversations", () => {
  let t: ReturnType<typeof setup>;
  beforeAll(() => {
    t = setup();
  });
  const bot = botId(500);
  const thread = threadId(500, 7);

  // Characters of the answer, SQL statements, calls to bb.
  it.each<[string, unknown, number, number, number]>([
    // What the panel released before bots.v2 reads: every bot with all of its conversations
    // and its drawing.
    ["bots.v1.list", {}, 11_000_000, 3, 0],
    ["bots.v1.forThread", { threadId: thread }, 100, 3, 0],
    ["bots.v1.get", { botId: bot }, 30_000, 3, 0],
    ["bots.v1.events", { botId: bot }, 100, 3, 0],
    // The bots and their sections, one statement each; a bot's look rides beside the
    // appearance a sidebar released before looks reads.
    ["bots.v2.list", {}, 750_000, 2, 0],
    [
      "bots.v2.forThreads",
      { keys: Array.from({ length: 200 }, (_, i) => threadId(i, 3)) },
      30_000,
      1,
      0,
    ],
    ["bots.v2.threads", { botId: bot }, 7_000, 4, 0],
    ["bots.v2.get", { botId: bot }, 21_000, 2, 0],
    // Two more read whether the bot's Telegram bot or Slack app stopped.
    ["bots.v2.instructions", { botId: bot }, HOST_INSTRUCTIONS_MAX * 1.5, 6, 0],
    ["bots.v2.mains", { keys: Array.from({ length: 200 }, (_, i) => botId(i)) }, 12_000, 402, 1],
  ])("%s costs what its answer does", async (method, input, characters, statements, calls) => {
    const cost = await t.rpc(method, input);
    expect(cost.result.length).toBeLessThanOrEqual(characters);
    expect(cost.sql).toBeLessThanOrEqual(statements);
    expect(cost.calls).toBeLessThanOrEqual(calls);
  });

  it("only the sidebar skips the ancestor lookup for roots", async () => {
    const { result } = await t.rpc("bots.v2.mains", { keys: [bot] });
    expect(JSON.parse(result)).toEqual({ [bot]: threadId(500, 0) });
    expect(t.calls).toEqual(["list"]);

    await t.rpc("bots.v2.main", { botId: bot });
    expect(t.calls).toEqual(["list", "ancestors"]);
  });

  it("an agent gets its whole instructions, and the rest of the bots by name", async () => {
    const { result, sql } = await t.cost(() =>
      t.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ thread: { id: thread } }),
      ),
    );
    expect(sql).toBeLessThanOrEqual(7);
    expect(result.instructions!.length).toBeLessThanOrEqual(HOST_INSTRUCTIONS_MAX);
    expect(result.instructions).toContain("i".repeat(INSTRUCTIONS_MAX));
    expect(result.instructions).toContain("m".repeat(MEMORY_MAX));
    expect(result.instructions).toContain(botId(19));
    expect(result.instructions).not.toContain(botId(20));
    expect(result.instructions).toContain(`${BOTS - 1 - 20} more`);
    const found = JSON.parse(
      String(
        await t.harness.behavior.callAgentTool("bot_find", { query: '"""' }, { threadId: thread }),
      ),
    ) as { bots: unknown[]; total: number };
    expect(found.bots).toHaveLength(20);
    expect(found.total).toBe(BOTS - 1);
  });

  it("a write costs the same in a bot of 50 conversations and tells only what it changed", async () => {
    const write = async (method: string, input: unknown, statements: number) =>
      expect((await t.rpc(method, input)).sql).toBeLessThanOrEqual(statements);
    const moved = threadId(500, 40);
    const seen = async (id: string) => {
      const { result } = await t.rpc("bots.v2.forThreads", { keys: [id] });
      const { assignment, completed } = (
        JSON.parse(result) as Record<string, { assignment: string; completed: boolean }>
      )[id]!;
      const branch = [{ threadId: id, assignment, completed }];
      return { threadId: id, parentThreadId: null, branch, shownDone: completed };
    };
    const [source, target] = [await seen(moved), await seen(thread)];
    const before = t.harness.experimental_rpcInvalidations.length;
    await write(
      "bots.v2.moveThreads",
      {
        botId: bot,
        sources: [source],
        target: { ...target, placement: "before" },
        levelShown: true,
      },
      20,
    );
    // Four of them read the new bot's setup for the note to the thread; two
    // end the thread's Telegram conversation and its requests there, two its
    // Slack conversation and its requests there.
    await write("bots.v1.assign", { threadId: moved, botId: botId(501), place: "first" }, 23);
    await write("bots.v1.setCompleted", { threadId: thread, completed: true }, 8);
    await write("bots.v1.setCompleted", { threadId: thread, completed: false }, 8);
    expect(
      t.harness.experimental_rpcInvalidations.slice(before).map((tags) => [...tags!].sort()),
    ).toEqual([
      [`conversations:${bot}`, `thread:${moved}`],
      [
        `conversations:${bot}`,
        `conversations:${botId(501)}`,
        `events:${botId(501)}`,
        `thread:${moved}`,
      ],
      [`conversations:${bot}`, `thread:${thread}`],
      [`conversations:${bot}`, `thread:${thread}`],
    ]);
  });

  it.each(["thread.active", "thread.idle", "thread.failed", "thread.deleted"] as const)(
    "%s of a conversation of no bot tells nothing",
    async (event) => {
      const before = t.harness.experimental_rpcInvalidations.length;
      const { sql } = await t.cost(async () => {
        await t.harness.behavior.emitThreadEvent(event, {
          thread: makeThreadResponse({ id: "thr_free" }),
          error: "boom",
          lastAssistantText: null,
        } as never);
      });
      expect(sql).toBeLessThanOrEqual(event === "thread.deleted" ? 9 : 6);
      expect(t.harness.experimental_rpcInvalidations).toHaveLength(before);
    },
  );

  it("the command finds a page of bots and says how many more there are", async () => {
    const { result, sql } = await t.cost(() => t.harness.behavior.runCli(["find"]));
    expect(sql).toBeLessThanOrEqual(2);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(201);
    expect(result.stdout).toContain("800 more");
    const all = await t.cost(() => t.harness.behavior.runCli(["list", "--json"]));
    expect(all.sql).toBeLessThanOrEqual(2);
    expect(JSON.parse(all.result.stdout)).toHaveLength(BOTS);
  });

  it("auto-complete asks bb about pages, and about single conversations only before marking them", async () => {
    const pages = CONVERSATIONS / 200;
    const old = [threadId(10, 5), threadId(20, 6), threadId(999, 49)];
    for (const id of old) t.quiet.add(id);
    const { calls } = await t.cost(() => t.harness.behavior.runSchedule(AUTO_COMPLETE_SCHEDULE));
    // A list per page; for each page with a quiet conversation also the main
    // conversation (3 calls), the branches and the last look at it (3).
    expect(calls).toBeLessThanOrEqual(pages + old.length * 8);
    const members = JSON.parse((await t.rpc("bots.v2.forThreads", { keys: old })).result) as Record<
      string,
      { completed: boolean }
    >;
    expect(old.map((id) => members[id]!.completed)).toEqual([true, true, true]);
    t.quiet.clear();
    for (const id of old) await t.rpc("bots.v1.setCompleted", { threadId: id, completed: false });
  });

  it("looking for missed events asks bb about pages only", async () => {
    const { calls } = await t.cost(() => t.harness.behavior.runSchedule(UPKEEP_SCHEDULE));
    expect(calls).toBeLessThanOrEqual(CONVERSATIONS / 200 + 1);
    expect(new Set(t.calls)).toEqual(new Set(["list"]));
    const run = t.harness.behavior.runService(RECONCILE_SERVICE);
    run.controller.abort();
    await run.done;
  });

  // At start and every hour: the bots' conversations by pages, then all of bb's
  // list for continuations, by offset until a short page. The numbers are those
  // of the plan's open item "going on without OFFSET".
  it("looking for missed events with all 50 000 conversations in bb's list", async () => {
    for (let i = 0; i < BOTS; i += 1)
      for (let j = 0; j < EACH; j += 1) t.common.push(threadId(i, j));
    t.skipped.rows = 0;
    const { calls } = await t.cost(() => t.harness.behavior.runSchedule(UPKEEP_SCHEDULE));
    t.common.length = 0;
    const pages = CONVERSATIONS / 200;
    expect(calls).toBe(pages + pages + 1);
    expect(new Set(t.calls)).toEqual(new Set(["list"]));
    expect(t.skipped.rows).toBe((200 * pages * (pages + 1)) / 2);
    expect(t.skipped.rows).toBe(6_275_000);
  });

  it("removing a bot costs the same however many there are", async () => {
    // Ten of them are Slack's, ten Telegram's and two the chat record's: the
    // bot's rows, one table each, and its secure forms in flight.
    // One more closes what its scheduled tasks posted in chats.
    const { sql } = await t.rpc("bots.v1.remove", { botId: botId(0) });
    expect(sql).toBeLessThanOrEqual(35);
    expect(t.db.prepare("SELECT COUNT(*) AS n FROM bot_threads").get()).toEqual({
      n: CONVERSATIONS - EACH,
    });
  });
});
