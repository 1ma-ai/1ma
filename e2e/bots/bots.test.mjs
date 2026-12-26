import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { MAC_WINDOW_BUTTONS } from "../lib/mac-app.mjs";
import { STUB_MODEL, STUB_PROVIDER, waitFor } from "../lib/servers.mjs";
import {
  BOTS,
  builtIn,
  screenshotDir,
  completedOf,
  conversations,
  diagnose,
  exchangeOf,
  createBot,
  fleet,
  hiddenOf,
  packages,
  projects,
  regularThread,
  rename,
  repoDir,
  rpc,
  say,
  server,
  setUp,
  SIDEBAR,
  signal,
  startConversation,
  stubCall,
  stubLog,
  stubRecords,
  thread,
  turnsDone,
  waitNotice,
  waitStatus,
  waitTurns,
} from "./harness.mjs";
import {
  boxOf,
  expandBot,
  foldedBots,
  fontOf,
  gapAbove,
  iconOf,
  launch,
  pageTitleLeft,
  parentRowGeometry,
  openApp,
  pixelAt,
  screenshot,
  selectNavigation,
  groupsOf,
  selectSidebar,
  setFoldedBots,
  sidebarChoice,
  threadLink,
  VIEWPORT,
  waitDrawn,
} from "./sidebar.mjs";
import {
  ANSWER,
  ANSWER_COLOR,
  BB_PALETTE,
  DEVICES,
  PALETTE,
  SAMPLE_ANSWER,
  colorsOf,
  layersOf,
  measure,
  measureBanners,
  measureChrome,
  measureComposer,
  measureCompactChip,
  measureSend,
  measureSteps,
  measurePluginDialog,
  shadowsOf,
  STOCK_PLUGIN_THEME,
  newServerAppearance,
  openThread,
  px,
  shoot,
  usePalette,
  waitPalette,
} from "./typography.mjs";
import {
  DOMAIN,
  GATEWAY,
  abortedSend,
  foreignClient,
  issuingRoot,
  logFiles,
  pluginDir as gatewayDir,
  portOpen,
  send,
  startServers,
  stopServers,
  writeConfig,
} from "./gateway.mjs";
import {
  BOT_USER as SLACK_BOT_USER,
  DM as SLACK_DM,
  OWNER as SLACK_OWNER,
  PERSON as SLACK_PERSON,
  PERSON_DM as SLACK_PERSON_DM,
  SECRET_MARKER as SLACK_SECRET,
  REFRESH_TOKEN as SLACK_REFRESH,
  SLACK_ALLOW_BASE,
  fakeSlack,
} from "./slack.mjs";
import { BOT_TOKEN, BOT_USER, fakeTelegram } from "./telegram.mjs";

const SECOND = 1000;
async function activeThreadIds() {
  const threads = await server.api("GET", "/threads?limit=200&archived=false");
  return new Set(threads.map((row) => row.id));
}

async function counts(page, places) {
  const entries = await Promise.all(
    Object.entries(places).map(async ([name, [scope, threadId]]) => [
      name,
      await page.locator(`${scope} a[data-sidebar-thread-id="${threadId}"]`).count(),
    ]),
  );
  return Object.fromEntries(entries);
}
const letterOutputs = (since) =>
  stubRecords()
    .filter((entry) => entry.kind === "tool" && entry.name === "bot_message")
    .slice(since);
const lettersToAlice = (since) =>
  letterOutputs(since).filter((entry) => entry.output?.includes("for Alice"));

// What the released server leaves behind for the update to keep: a hidden
// bot with two conversations, a plain task and the sidebar chosen.
const released = {};
async function leaveReleasedData() {
  released.bot = await createBot("Rollout Bot", { role: "Steady" });
  released.first = await startConversation(released.bot, "[stub:reply first]", projects.alpha);
  released.second = await startConversation(released.bot, "[stub:reply second]", projects.alpha);
  released.plain = regularThread(projects.alpha, "Rollout plain");
  await Promise.all(
    [released.first, released.second, released.plain].map((id) => waitTurns(id, 1)),
  );
  await rpc("bots.v1.setHidden", { botId: released.bot.id, hidden: true });
  released.sidebar = await selectSidebar();
}

before(() => setUp(leaveReleasedData));
after(() => fleet.stopAll());

// A user's server gets this build as an update of the released package: the
// plugins come with the package and keep what the released ones stored.
describe("a server updated from the released 1ma package", () => {
  let browser;

  before(async () => {
    browser = await launch();
  });

  after(async () => {
    await browser?.close();
    if (released.bot !== undefined) await rpc("bots.v1.remove", { botId: released.bot.id });
  });

  it("runs the Bots and Sidebar built into this build", async () => {
    const plugins = await builtIn(packages.built);
    for (const id of [BOTS, SIDEBAR]) assert.equal(plugins.get(id).source, `builtin:${id}`);
  });

  it("keeps the released bot, its conversations and the sidebar choice", async () => {
    assert.deepEqual(released.sidebar, { provider: "1ma-sidebar/thread-list", mode: "project" });
    assert.deepEqual(await sidebarChoice(), released.sidebar);
    const kept = hiddenOf(released.bot.id);
    assert.equal(kept.hidden, true);
    assert.equal(typeof kept.hiddenAt, "number");
    assert.equal(
      (await rpc("bots.v1.forThread", { threadId: released.first }))?.botId,
      released.bot.id,
    );
    const listed = (await conversations(released.bot.id)).map(({ threadId }) => threadId);
    for (const id of [released.first, released.second]) assert.ok(listed.includes(id), id);
  });

  it("draws the hidden bot's conversations in their project, and under it once shown", async () => {
    const { context, page, problems } = await openApp(browser, "light");
    const bot = page.locator(`[data-bot-id="${released.bot.id}"]`);
    try {
      await waitDrawn(page, threadLink(page, released.plain), "updated-plain-thread");
      await waitDrawn(page, page.locator("[data-1ma-hidden-bots]"), "updated-hidden-line");
      await threadLink(page, released.second).waitFor({ timeout: 30 * SECOND });
      const layout = await groupsOf(page, ["Alpha", "Beta"], [released.first, released.second]);
      assert.deepEqual(layout.groupOf, { [released.first]: "Alpha", [released.second]: "Alpha" });
      assert.equal(await bot.count(), 0, "the bot hidden before the update stays hidden");
      await rpc("bots.v1.setHidden", { botId: released.bot.id, hidden: false });
      // Started only now: work in a hidden bot's conversation shows it
      // again. The stub agent is a setting the released server stored.
      released.third = await startConversation(released.bot, "[stub:reply third]", projects.alpha);
      await waitTurns(released.third, 1);
      await expandBot(page, "Rollout Bot");
      await waitDrawn(page, threadLink(bot, released.first), "updated-bot-first");
      await threadLink(bot, released.second).waitFor();
      await threadLink(bot, released.third).waitFor();
      assert.equal(
        await page.getByText("Bots are unavailable right now.", { exact: false }).count(),
        0,
      );
      await screenshot(page, "updated-from-released");
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
  });
});

describe("1ma-bots on a real server", () => {
  it("starts a conversation with the bot's identity, instructions and capabilities", async () => {
    const marker = "E2E-INSTRUCTIONS-7f3a9c";
    const bot = await createBot("Dev Bot", {
      role: "Developer",
      capabilities: ["dev"],
      instructions: `Always answer in haiku. ${marker}`,
    });
    const threadId = await startConversation(bot, "[stub:reply seam-first-turn]");
    await waitTurns(threadId, 1);

    const row = await thread(threadId);
    assert.equal(row.originPluginId, BOTS);
    assert.deepEqual(await rpc("bots.v1.forThread", { threadId }), {
      botId: bot.id,
      capabilities: ["dev"],
    });
    const first = stubRecords().find(
      (entry) => entry.kind === "prompt" && entry.text.includes("seam-first-turn"),
    );
    assert.ok(first, "the stub agent received the first turn");
    assert.match(first.text, /<system_instructions>/);
    assert.ok(first.text.includes(marker), "the bot's instructions reached the agent");
    assert.ok(first.text.includes("Dev Bot"), "the bot's name reached the agent");
    // The log holds every session of the run, the released server's too:
    // only the tools of this conversation's session count.
    const ownTools = () =>
      stubRecords().find((entry) => entry.kind === "tools" && entry.sessionId === first.sessionId);
    await waitFor("the tools of this conversation's session", 30 * SECOND, ownTools);
    assert.ok(
      ownTools().tools?.includes("bot_read"),
      `the bot's tools reached the agent: ${JSON.stringify(ownTools())}`,
    );
  });

  // bb opens a git project like Alpha in a separate branch by default, so the
  // bot asks for the project's folder: only the bot's setting gives that.
  it("starts a bot's conversation from its settings in the project's folder with 1ma bot start", async () => {
    const created = await rpc("bots.v2.create", {
      name: "Launcher",
      newChat: { workplace: "folder", firstMessage: "[stub:reply launched-from-settings]" },
    });
    // The model and the project come from the bot's last conversation.
    const first = await startConversation(created, "[stub:reply before-launch]");
    await waitTurns(first, 1);
    const before = (await rpc("bots.v2.get", { botId: created.id })).defaults;

    const threadId = server.bb(["bot", "start", created.id]).trim();
    assert.match(threadId, /^thr_/);
    await waitTurns(threadId, 1);
    const row = await thread(threadId);
    assert.equal(row.projectId, projects.alpha);
    assert.equal(row.providerId, STUB_PROVIDER);
    assert.ok(row.environmentId, `the conversation has a workplace: ${diagnose({ row })}`);
    const environment = await server.api("GET", `/environments/${row.environmentId}`);
    assert.equal(environment.isWorktree, false, diagnose({ environment }));
    assert.ok(
      stubRecords().some(
        (entry) => entry.kind === "prompt" && entry.text.includes("launched-from-settings"),
      ),
      "the first message from the settings reached the agent",
    );
    assert.deepEqual(
      (await conversations(created.id)).map(({ threadId: id, startedFromBot }) => [
        id,
        startedFromBot,
      ]),
      [
        [first, true],
        [threadId, true],
      ],
      "the new conversation stands right after the main one",
    );
    assert.deepEqual(
      (await rpc("bots.v2.get", { botId: created.id })).defaults,
      before,
      "a start without a person leaves the last conversation's choices",
    );
  });

  it("refuses to mark a conversation done while a question waits, and allows it after the answer", async () => {
    const bot = await createBot("Asker", { capabilities: ["dev"] });
    const threadId = await startConversation(bot, "[stub:ask Run the build]", projects.alpha, {
      permissionMode: "accept-edits",
    });
    const card = await waitFor("the pending question", 60 * SECOND, async () => {
      const cards = await server.api("GET", `/threads/${threadId}/interactions`);
      return cards.find((candidate) => candidate.status === "pending") ?? null;
    }).catch(async (error) => {
      const cards = await server.api("GET", `/threads/${threadId}/interactions`);
      throw new Error(`${error.message}\n${diagnose({ cards, thread: await thread(threadId) })}`);
    });
    await assert.rejects(
      rpc("bots.v1.setCompleted", { threadId, completed: true }),
      /waiting for the owner/,
    );
    assert.equal(await completedOf(bot.id, threadId), false);

    await server.api("POST", `/threads/${threadId}/interactions/${card.id}/resolve`, {
      decision: "allow_once",
      grantedPermissions: null,
    });
    await waitTurns(threadId, 1);
    await waitStatus(threadId, "idle");
    await rpc("bots.v1.setCompleted", { threadId, completed: true });
    assert.equal(await completedOf(bot.id, threadId), true);
  });

  it("keeps a conversation done when bb tells it about its new sub-thread", async () => {
    const bot = await createBot("Parent Bot");
    const ids = [];
    for (const name of ["parent", "child"]) {
      const id = await startConversation(bot, `[stub:reply ${name}]`);
      ids.push(id);
      await waitTurns(id, 1);
      await waitStatus(id, "idle");
    }
    const [parent, child] = ids;
    await rpc("bots.v1.setCompleted", { threadId: parent, completed: true });
    await server.api("PATCH", `/threads/${child}`, { parentThreadId: parent });
    await waitNotice(parent, "ownership-assigned", child);
    await waitStatus(parent, "idle");
    assert.equal(await completedOf(bot.id, parent), true);

    await say(parent, "[stub:reply again]");
    await waitFor(
      "the owner's message brings it back",
      60 * SECOND,
      async () => (await completedOf(bot.id, parent)) === false,
    );
  });

  it("a bot archives its finished task with the subtask under it, brings both back and archives the task it works in", async () => {
    const bot = await createBot("Archivist");
    const worker = await startConversation(bot, "[stub:reply worker]");
    const finished = await startConversation(bot, "[stub:reply finished]");
    const under = regularThread(projects.alpha, "Under the finished one");
    for (const id of [worker, finished, under]) {
      await waitTurns(id, 1);
      await waitStatus(id, "idle");
    }
    await server.api("PATCH", `/threads/${under}`, { parentThreadId: finished });
    await waitNotice(finished, "ownership-assigned", under);
    await waitStatus(finished, "idle");
    const archived = async (ids) =>
      (await Promise.all(ids.map(async (id) => (await thread(id)).archivedAt !== null))).every(
        Boolean,
      );
    const outputs = (name) =>
      stubRecords().filter((entry) => entry.kind === "tool" && entry.name === name);

    await say(worker, stubCall("bot_archive_task", { threadId: finished }));
    await waitFor("the finished task and its subtask in the archive", 60 * SECOND, () =>
      archived([finished, under]),
    );
    assert.match(
      outputs("bot_archive_task").at(-1)?.output ?? "",
      /deleted for good once .* not before /,
    );

    await waitStatus(worker, "idle");
    await say(worker, stubCall("bot_restore_task", { threadId: finished }));
    await waitFor("both back from the archive", 60 * SECOND, async () =>
      (await Promise.all([finished, under].map(async (id) => (await thread(id)).archivedAt))).every(
        (at) => at === null,
      ),
    );

    await waitStatus(worker, "idle");
    await say(worker, stubCall("bot_archive_task", {}));
    await waitFor("the thread it works in in the archive", 60 * SECOND, () => archived([worker]));
  });

  it("reopens a done conversation when the owner presses Send now on a queued message", async () => {
    const bot = await createBot("Sender", { capabilities: ["dev"] });
    const threadId = await startConversation(bot, "[stub:reply first]");
    await waitTurns(threadId, 1);
    await waitStatus(threadId, "idle");

    await say(threadId, "[stub:until sender-may-finish]");
    try {
      await waitStatus(threadId, "active");
      await rpc("bots.v1.setCompleted", { threadId, completed: true });
      assert.equal(await completedOf(bot.id, threadId), true);

      await server.api("POST", `/threads/${threadId}/queued-messages`, {
        input: [{ type: "text", text: "[stub:reply queued-by-owner]", mentions: [] }],
      });
      const [queued] = await server.api("GET", `/threads/${threadId}/queued-messages`);
      assert.ok(queued, "the message waits in the queue of the busy conversation");
      assert.equal(await completedOf(bot.id, threadId), true, "queueing alone changes nothing");

      await server.api("POST", `/threads/${threadId}/queued-messages/${queued.id}/send`, {
        mode: "auto",
      });
    } finally {
      signal("sender-may-finish");
    }
    await waitFor("the conversation to reopen", 180 * SECOND, async () => {
      return (await completedOf(bot.id, threadId)) === false;
    });
    await waitFor("the queued message to reach the agent", 120 * SECOND, async () =>
      stubRecords().some(
        (entry) => entry.kind === "prompt" && entry.text.includes("queued-by-owner"),
      ),
    );
  });

  it("keeps a letter queued in a busy conversation out of its exchange until it is dispatched", async () => {
    const alice = await createBot("Alice", { capabilities: ["dev"] });
    const bruno = await createBot("Bruno", { capabilities: ["dev"] });
    const aliceThread = await startConversation(alice, "[stub:reply ready-a]");
    const brunoThread = await startConversation(bruno, "[stub:reply ready-b]");
    await Promise.all([waitTurns(aliceThread, 1), waitTurns(brunoThread, 1)]);
    await Promise.all([waitStatus(aliceThread, "idle"), waitStatus(brunoThread, "idle")]);

    const known = letterOutputs(0).length;
    const toAlice = (text) => ({ to: alice.id, threadId: aliceThread, text });
    // Bruno's busy turn writes to Alice after Alice's letter is already queued
    // behind it; the letter text itself makes Bruno write to Alice once more
    // when it is finally dispatched.
    const second = stubCall("bot_message", toAlice("second-from-bruno"));
    await say(
      brunoThread,
      `[stub:until bruno-may-write] ${stubCall("bot_message", toAlice("first-from-bruno"))}`,
    );
    await waitStatus(brunoThread, "active");
    // Bruno's own exchange starts with his first letter in this turn.
    const before = exchangeOf(brunoThread);
    await say(
      aliceThread,
      stubCall("bot_message", { to: bruno.id, threadId: brunoThread, text: second }),
    );

    await waitFor("Alice's letter to be queued", 60 * SECOND, async () => {
      const queued = await server.api("GET", `/threads/${brunoThread}/queued-messages`);
      return queued.length === 1;
    });
    const waiting = exchangeOf(brunoThread);
    assert.deepEqual(
      waiting,
      { chain: before.chain, waiting: 1 },
      `a queued letter leaves Bruno's exchange alone; the queue: ${JSON.stringify(
        (await server.api("GET", `/threads/${brunoThread}/queued-messages`)).map((row) => [
          row.state,
          row.waitingOn,
        ]),
      )}; Alice's exchange: ${JSON.stringify(exchangeOf(aliceThread))}`,
    );
    const alicesExchange = exchangeOf(aliceThread).chain;
    assert.ok(alicesExchange);
    // Bruno's turn waits for this signal, so the queue is read while it runs.
    signal("bruno-may-write");
    const observed = {
      queued: await server.api("GET", `/threads/${brunoThread}/queued-messages`),
      status: (await thread(brunoThread)).status,
    };
    const mine = await waitFor("Bruno's own letter", 120 * SECOND, async () =>
      lettersToAlice(known).find(Boolean),
    );
    assert.match(
      mine.output,
      /^Letter 1\//,
      `Bruno's turn is still in his own exchange while Alice's letter waits in the queue\n${diagnose(observed)}`,
    );
    // "Letter 1/" is the proof that Bruno's letter opened his own exchange:
    // Alice's already holds her letter, so joining it would number his 2.
    // Reading the table here would race the queue draining once his turn ends.

    const again = await waitFor(
      "the dispatched letter to make Bruno write again",
      180 * SECOND,
      async () => (lettersToAlice(known).length >= 2 ? lettersToAlice(known) : null),
    );
    assert.match(
      again[1].output,
      /^Letter 2\//,
      "after dispatch Bruno's next letter continues Alice's exchange",
    );
    assert.equal(exchangeOf(brunoThread).chain?.id, alicesExchange.id);
  });

  it("catches up with what happened while it was disabled", async () => {
    const bot = await createBot("Sleeper");
    const worked = await startConversation(bot, "[stub:reply worked]", projects.alpha, {
      providerId: "acp-omp",
    });
    const quiet = await startConversation(bot, "[stub:reply quiet]");
    const deleted = await startConversation(bot, "[stub:reply deleted]");
    for (const id of [worked, quiet, deleted]) {
      await waitTurns(id, 1);
      await waitStatus(id, "idle");
    }
    for (const threadId of [worked, quiet])
      await rpc("bots.v1.setCompleted", { threadId, completed: true });
    await rpc("bots.v1.setHidden", { botId: bot.id, hidden: true });
    server.bb(["plugin", "disable", BOTS]);
    let fork;
    try {
      await say(worked, "[stub:reply while-disabled]");
      await waitTurns(worked, 2);
      await waitStatus(worked, "idle");
      fork = await server.api("POST", "/threads/fork", {
        sourceThreadId: worked,
        title: "Continued while disabled",
        input: [{ type: "text", text: "[stub:reply continued]", mentions: [] }],
      });
      await waitTurns(fork.id, 1);
      await rename(quiet, "Renamed while disabled");
      server.bb(["thread", "delete", deleted, "--yes"]);
    } finally {
      server.bb(["plugin", "enable", BOTS]);
    }
    const state = async () => ({
      hidden: (await rpc("bots.v1.get", { botId: bot.id })).hidden,
      conversations: (await conversations(bot.id))
        .map(({ threadId, completed }) => [threadId, completed])
        .toSorted(),
    });
    const expected = {
      hidden: false,
      conversations: [
        [worked, false],
        [quiet, true],
        [fork.id, false],
      ].toSorted(),
    };
    await waitFor(
      "the bot to show what happened",
      60 * SECOND,
      async () => JSON.stringify(await state()) === JSON.stringify(expected),
    ).catch(() => undefined);
    assert.deepEqual(await state(), expected);
  });
});

// Real Codex and OpenCode cards are not in CI: the ACP stub stands in for the
// agent, so the card is answered through the server's interactions API.
describe("routines on a real server", () => {
  const fixture = {};
  const YES = { answers: { routine: { selected: ["yes"] } } };
  const routineNamed = async (name) =>
    (await rpc("bots.v2.routines", {})).routines.find((routine) => routine.name === name) ?? null;
  const pendingCard = (threadId) =>
    waitFor(`a routine card in ${threadId}`, 60 * SECOND, async () => {
      const cards = await server.api("GET", `/threads/${threadId}/interactions`);
      return cards.find((card) => card.status === "pending") ?? null;
    }).catch(async (error) => {
      const cards = await server.api("GET", `/threads/${threadId}/interactions`);
      throw new Error(`${error.message}\n${diagnose({ cards, thread: await thread(threadId) })}`);
    });
  const toolOutputs = () =>
    stubRecords().filter((entry) => entry.kind === "tool" && entry.name === "routine_create");

  before(async () => {
    fixture.bot = await rpc("bots.v2.create", {
      name: "Planner",
      newChat: {
        projectId: projects.alpha,
        execution: { providerId: STUB_PROVIDER, model: STUB_MODEL, reasoningLevel: "medium" },
        permissionMode: "accept-edits",
        workplace: "folder",
      },
    });
    fixture.owner = await startConversation(fixture.bot, "[stub:reply planner-ready]");
    await waitTurns(fixture.owner, 1);
    await waitStatus(fixture.owner, "idle");
  });

  it("turns a routine on when the owner confirms its card, and leaves one off when the card is cancelled", async () => {
    const { bot, owner } = fixture;
    await say(
      owner,
      stubCall("routine_create", {
        bot: bot.id,
        name: "Morning digest",
        message: stubCall("routine_create", {
          bot: bot.id,
          name: "Proposed by a run",
          message: "[stub:reply proposed-run]",
          cron: "0 9 1 1 *",
          timezone: "UTC",
        }),
        cron: "0 9 1 1 *",
        timezone: "UTC",
      }),
    );
    const card = await pendingCard(owner);
    await server.api("POST", `/threads/${owner}/interactions/${card.id}/respond`, { value: YES });
    // The tool call returned when the card opened; its result comes as a new turn.
    await waitFor("the owner's answer to reach the agent", 60 * SECOND, async () =>
      stubRecords().some(
        (entry) =>
          entry.kind === "prompt" &&
          /The owner turned on the routine «Morning digest»/.test(entry.text ?? ""),
      ),
    );
    await waitTurns(owner, 3);
    await waitStatus(owner, "idle");
    fixture.confirmed = await routineNamed("Morning digest");
    assert.ok(fixture.confirmed, diagnose({ routines: await rpc("bots.v2.routines", {}) }));
    assert.equal(fixture.confirmed.enabled, true, diagnose({ routine: fixture.confirmed }));
    assert.equal(fixture.confirmed.proposed, false);

    await say(
      owner,
      stubCall("routine_create", {
        bot: bot.id,
        name: "Evening digest",
        message: "[stub:reply evening]",
        cron: "0 18 1 1 *",
        timezone: "UTC",
      }),
    );
    const second = await pendingCard(owner);
    await server.api("POST", `/threads/${owner}/interactions/${second.id}/cancel`);
    await waitTurns(owner, 4);
    await waitStatus(owner, "idle");
    fixture.cancelled = await routineNamed("Evening digest");
    assert.ok(fixture.cancelled);
    assert.equal(fixture.cancelled.enabled, false, diagnose({ routine: fixture.cancelled }));
    assert.equal(fixture.cancelled.proposed, true);
  });

  it("runs a routine from the terminal in a task of its bot, which a proposal from that task leaves off without a card", async () => {
    const { bot, confirmed } = fixture;
    assert.ok(confirmed, "the routine of the previous case");
    const started = server.bb(["bot", "routine", "run", confirmed.id]);
    const runThread = /thr_[\w-]+/.exec(started)?.[0];
    assert.ok(runThread, `the run names its task: ${started}`);
    fixture.runThread = runThread;
    assert.equal((await thread(runThread)).title, "Morning digest");
    assert.ok(
      (await conversations(bot.id)).some((row) => row.threadId === runThread),
      "the run task is in the bot's list",
    );
    await waitTurns(runThread, 1);
    const finished = await waitFor("the run to finish", 3 * 60 * SECOND, async () => {
      const { runs } = await rpc("bots.v2.routine", { routineId: confirmed.id });
      const run = runs.find((candidate) => candidate.threadId === runThread);
      return run !== undefined && run.status !== "queued" && run.status !== "running" ? run : null;
    });
    assert.equal(finished.status, "succeeded", diagnose({ run: finished }));

    const proposal = await routineNamed("Proposed by a run");
    assert.ok(proposal, diagnose({ routines: await rpc("bots.v2.routines", {}) }));
    assert.equal(proposal.enabled, false);
    assert.equal(proposal.proposed, true);
    assert.match(toolOutputs().at(-1)?.output ?? "", /Saved as a proposal, off/);
    assert.deepEqual(await server.api("GET", `/threads/${runThread}/interactions`), []);

    const listed = server
      .bb(["bot", "routines", bot.id])
      .trim()
      .split("\n")
      .map((line) => line.split("\t"))
      .map(([id, name, , state]) => [id, name, state])
      .toSorted(([, a], [, b]) => a.localeCompare(b));
    assert.deepEqual(listed, [
      [fixture.cancelled.id, "Evening digest", "proposed"],
      [confirmed.id, "Morning digest", "on"],
      [proposal.id, "Proposed by a run", "proposed"],
    ]);
  });

  it("lists the routines on the Routines tab with what each one is doing", async () => {
    const browser = await launch();
    try {
      const { context, page, problems } = await openApp(browser, "light");
      try {
        await page.goto(`${server.url}/plugins/${BOTS}/bots/routines`);
        const rowOf = (name) => page.locator("[data-resource-row]", { hasText: name });
        await waitDrawn(page, rowOf("Proposed by a run"), "routines-tab");
        await screenshot(page, "routines-tab");
        assert.equal(
          await page
            .getByRole("switch", { name: "Pause Morning digest", exact: true })
            .getAttribute("aria-checked"),
          "true",
        );
        assert.equal(
          await rowOf("Morning digest").getByRole("img", { name: "Next run" }).count(),
          1,
        );
        for (const name of ["Proposed by a run", "Evening digest"]) {
          await rowOf(name).getByText("Proposed by the bot", { exact: true }).waitFor();
          assert.equal(
            await page
              .getByRole("switch", { name: `Turn on ${name}`, exact: true })
              .getAttribute("aria-checked"),
            "false",
          );
        }
        assert.deepEqual(problems, []);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });

  it("shows the bot's routines in its task's Info, and leads to them on the Routines page", async () => {
    const { bot, owner } = fixture;
    const browser = await launch();
    try {
      const { context, page, problems } = await openApp(browser, "light");
      try {
        await page.goto(`${server.url}/projects/${projects.alpha}/threads/${owner}`);
        const info = page.getByTestId("thread-info-tab").getByRole("button");
        const openPanel = page.getByRole("button", { name: "Show right panel" });
        await waitDrawn(page, openPanel.or(info).first(), "info-routines-panel");
        if (await openPanel.isVisible()) await openPanel.click();
        await info.click();
        const morning = page.getByRole("switch", { name: "Pause Morning digest", exact: true });
        await waitDrawn(page, morning, "info-routines");
        assert.equal(await morning.getAttribute("aria-checked"), "true");
        for (const name of ["Evening digest", "Proposed by a run"]) {
          assert.equal(
            await page
              .getByRole("switch", { name: `Turn on ${name}`, exact: true })
              .getAttribute("aria-checked"),
            "false",
          );
        }
        await screenshot(page, "info-routines");
        // Real clicks: the switch sits on the row, whose click opens the routine.
        await morning.click();
        const resume = page.getByRole("switch", { name: "Turn on Morning digest", exact: true });
        await waitFor("Morning digest paused", 30 * SECOND, async () =>
          (await resume.count()) === 1 ? true : null,
        );
        assert.equal((await routineNamed("Morning digest")).enabled, false);
        assert.ok(page.url().includes(owner), "the task stays open after the switch");
        await resume.click();
        await morning.waitFor();
        assert.equal((await routineNamed("Morning digest")).enabled, true);
        await page.getByRole("button", { name: "Show in Routines", exact: true }).click();
        await page.waitForURL((url) => url.pathname.endsWith(`/bots/routines/${bot.id}`));
        assert.deepEqual(problems, []);
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
});

describe("a bot's Telegram bot", () => {
  const telegram = fakeTelegram();
  const OWNER = { id: 5005, is_bot: false, first_name: "Owner", language_code: "en" };
  const PERSON = {
    id: 6006,
    is_bot: false,
    first_name: "Ivan",
    username: "ivan_e2e",
    language_code: "en",
  };
  const STRANGER = { id: 7007, is_bot: false, first_name: "Eve", language_code: "en" };
  const fixture = {};
  const lastOutput = (name) =>
    stubRecords()
      .filter((entry) => entry.kind === "tool" && entry.name === name)
      .at(-1)?.output ?? "";
  const answered = (text) =>
    telegram.sent().some((call) => call.params.chat_id === OWNER.id && call.params.text === text);

  before(async () => {
    await telegram.start();
    fixture.bot = await rpc("bots.v2.create", {
      name: "Courier",
      newChat: {
        projectId: projects.alpha,
        execution: { providerId: STUB_PROVIDER, model: STUB_MODEL, reasoningLevel: "medium" },
        permissionMode: "accept-edits",
        workplace: "folder",
      },
    });
    fixture.owner = await startConversation(fixture.bot, "[stub:reply courier-ready]");
    await waitTurns(fixture.owner, 1);
    await waitStatus(fixture.owner, "idle");
  });
  after(() => telegram.stop());

  it("connects through the secure form, pairs the owner and answers Telegram messages in Telegram only", async () => {
    const { bot, owner } = fixture;
    await say(owner, stubCall("bot_telegram_connect", {}));
    await waitTurns(owner, 2);
    await waitStatus(owner, "idle");
    const file = /"file":"([^"]+)"/.exec(lastOutput("bot_telegram_connect"))?.[1];
    assert.ok(file, diagnose());
    fixture.handoff = file;
    // What `1ma secret request --write-env` writes once the owner pastes the
    // token; like it, the fixture creates the folder.
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `TELEGRAM_BOT_TOKEN='${BOT_TOKEN}'\n`, { mode: 0o600 });
    await say(owner, stubCall("bot_telegram_finish", {}));
    await waitTurns(owner, 3);
    await waitStatus(owner, "idle");
    const finished = lastOutput("bot_telegram_finish");
    assert.match(finished, new RegExp(`"username":"${BOT_USER.username}"`), diagnose());
    assert.equal(existsSync(file), false, "the form's file is removed");
    const pairCode = /pair \d{6}/.exec(finished)?.[0];
    assert.ok(pairCode, finished);
    assert.deepEqual(
      telegram.sent("deleteWebhook").map((call) => call.params),
      [{ drop_pending_updates: true }],
    );

    telegram.send(OWNER, pairCode);
    await waitFor("the bot to accept the pair code", 60 * SECOND, async () =>
      answered('Done: you own the bot "Courier". Write your tasks here.'),
    );

    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    telegram.send(OWNER, "[stub:reply Report is ready]");
    const task = await waitFor("a task of the bot from Telegram", 60 * SECOND, async () => {
      const started = (await conversations(bot.id)).find((row) => !before.has(row.threadId));
      return started?.threadId ?? null;
    });
    assert.equal((await thread(task)).title, "Telegram: [stub:reply Report is ready]");
    await waitFor("the answer in Telegram", 60 * SECOND, async () => answered("Report is ready"));

    await waitStatus(task, "idle");
    const sentBefore = telegram.sent().length;
    await say(task, "[stub:reply typed in 1ma]");
    await waitTurns(task, 2);
    await waitStatus(task, "idle");
    telegram.send(OWNER, "[stub:reply Second answer]");
    await waitFor("the second answer in Telegram", 60 * SECOND, async () =>
      answered("Second answer"),
    );
    assert.equal(await turnsDone(task), 3, "the second message went into the same task");
    assert.deepEqual(
      telegram
        .sent()
        .slice(sentBefore)
        .map((call) => call.params.text),
      ["Second answer"],
      "the turn the owner wrote in 1ma answered only in 1ma",
    );
    assert.equal(
      readFileSync(stubLog, "utf8").includes(BOT_TOKEN),
      false,
      "the agent never saw the token",
    );
  });

  it("asks the owner in Telegram before a command and goes on after Allow", async () => {
    const { bot } = fixture;
    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    telegram.send(OWNER, "/new [stub:ask Build from Telegram]");
    const asked = await waitFor(
      "the approval in Telegram",
      60 * SECOND,
      async () => telegram.sent().find((call) => call.params.reply_markup !== undefined) ?? null,
    );
    assert.equal(asked.params.chat_id, OWNER.id);
    assert.match(asked.params.text, /^"Courier" asks for permission:\n<b>/u);
    const buttons = asked.params.reply_markup.inline_keyboard.flat();
    assert.deepEqual(
      buttons.map((button) => button.text),
      ["Allow", "Deny"],
    );
    const task = (await conversations(bot.id)).find((row) => !before.has(row.threadId))?.threadId;
    assert.ok(task, "the message started a task");
    telegram.press(OWNER, asked.messageId, buttons[0].callback_data);
    const decided = await waitFor(
      "the task to go on",
      60 * SECOND,
      async () =>
        stubRecords().find(
          (entry) => entry.kind === "asked" && entry.title === "Build from Telegram",
        ) ?? null,
    );
    assert.equal(decided.outcome?.optionId, "allow", "Allow in Telegram allowed the command");
    await waitStatus(task, "idle");
    const edited = telegram.sent("editMessageText").at(-1)?.params;
    assert.equal(edited?.message_id, asked.messageId);
    assert.equal(edited?.text, `${asked.params.text}\n\n✓ Allowed by Owner`);
    assert.equal(edited?.reply_markup, undefined, "the buttons are gone");
  });

  it("lets a person the owner added write, and keeps strangers out", async () => {
    const { bot } = fixture;
    const to = (chatId, text) =>
      telegram.sent().some((call) => call.params.chat_id === chatId && call.params.text === text);
    telegram.send(OWNER, "/add");
    const picker = await waitFor(
      "the contact picker",
      60 * SECOND,
      async () =>
        telegram
          .sent()
          .find((call) => call.params.chat_id === OWNER.id && call.params.reply_markup?.keyboard) ??
        null,
    );
    assert.equal(picker.params.reply_markup.keyboard[0][0].request_users.user_is_bot, false);
    telegram.share(OWNER, [{ user_id: PERSON.id, first_name: "Ivan", username: "ivan_e2e" }]);
    await waitFor("the person added", 60 * SECOND, async () =>
      answered(
        `Done: Ivan (@ivan_e2e) can write to the bot. Send them the link: t.me/${BOT_USER.username}`,
      ),
    );

    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    telegram.send(STRANGER, "[stub:reply stranger got in]");
    const note = await waitFor(
      "the stranger told off",
      60 * SECOND,
      async () =>
        telegram
          .sent()
          .find(
            (call) =>
              call.params.chat_id === STRANGER.id &&
              call.params.text === "Only people Owner added can ask me.",
          ) ?? null,
    );
    assert.deepEqual(
      note.params.reply_markup.inline_keyboard.flat().map((button) => button.text),
      ["Request access"],
    );
    assert.match(note.params.reply_markup.inline_keyboard[0][0].callback_data, /^q:[0-9a-f]{16}$/u);
    telegram.send(PERSON, "[stub:reply Hello Ivan]");
    await waitFor("the answer to the person", 60 * SECOND, async () => to(PERSON.id, "Hello Ivan"));
    const started = (await conversations(bot.id)).filter((row) => !before.has(row.threadId));
    assert.equal(started.length, 1, "only the person's message started a task");
    const prompt = stubRecords().find(
      (entry) => entry.kind === "prompt" && entry.text.includes("[stub:reply Hello Ivan]"),
    );
    assert.match(prompt?.text ?? "", /from Ivan \(@ivan_e2e\).*they are not the owner/su);
    assert.equal(
      stubRecords().some(
        (entry) => entry.kind === "prompt" && entry.text.includes("stranger got in"),
      ),
      false,
      "the stranger's text reached no task",
    );
  });

  it("joins only a group the owner adds and answers a mention or a reply there, in the group", async () => {
    const bot = fixture.bot;
    const GROUP = { id: -1_000_000_500, type: "supergroup", title: "E2E team" };
    const OTHER = { id: -1_000_000_600, type: "supergroup", title: "Not ours" };
    const mention = `@${BOT_USER.username}`;
    const inGroup = (text) =>
      telegram.sent().find((call) => call.params.chat_id === GROUP.id && call.params.text === text);

    telegram.join(STRANGER, OTHER);
    await waitFor("the bot leaving a stranger's group", 60 * SECOND, async () =>
      telegram.sent("leaveChat").some((call) => call.params.chat_id === OTHER.id),
    );
    telegram.join(OWNER, GROUP);
    await waitFor("the greeting in the owner's group", 60 * SECOND, async () =>
      telegram
        .sent()
        .some(
          (call) =>
            call.params.chat_id === GROUP.id && /mention @courier_e2e_bot/u.test(call.params.text),
        ),
    );

    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    telegram.sendIn(GROUP, STRANGER, `${mention} [stub:reply stranger in the group]`);
    telegram.sendIn(GROUP, PERSON, "[stub:reply not addressed]");
    const asked = telegram.sendIn(GROUP, PERSON, `${mention} [stub:reply Hello group]`);
    const answer = await waitFor("the answer in the group", 60 * SECOND, async () =>
      inGroup("Hello group"),
    );
    assert.equal(answer.params.reply_parameters?.message_id, asked.message.message_id);
    telegram.sendIn(GROUP, OWNER, "[stub:reply Still the same task]", {
      reply_to_message: {
        message_id: answer.messageId,
        date: Math.floor(Date.now() / 1000),
        chat: GROUP,
        from: BOT_USER,
        text: "Hello group",
      },
    });
    await waitFor("the answer to the reply", 60 * SECOND, async () =>
      inGroup("Still the same task"),
    );
    const started = (await conversations(bot.id)).filter((row) => !before.has(row.threadId));
    assert.equal(started.length, 1, "the mention and the reply went to one task");
    for (const text of ["stranger in the group", "not addressed"])
      assert.equal(
        stubRecords().some((entry) => entry.kind === "prompt" && entry.text.includes(text)),
        false,
        `"${text}" reached no task`,
      );
  });

  it("hands the files of a Telegram message to the task, readable on disk", async () => {
    const bot = fixture.bot;
    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    const photo = Buffer.from("e2e photo bytes");
    const document = Buffer.from("e2e document bytes");
    telegram.sendFiles(
      OWNER,
      {
        caption: "/new [stub:reply Got the photo]",
        caption_entities: [{ type: "bot_command", offset: 0, length: 4 }],
        photo: [{ file_id: "e2e-photo", width: 4, height: 4, file_size: photo.length }],
      },
      { "e2e-photo": photo },
    );
    await waitFor("the answer about the photo", 60 * SECOND, async () => answered("Got the photo"));
    const task = (await conversations(bot.id)).find((row) => !before.has(row.threadId))?.threadId;
    assert.ok(task, "the photo started a task");
    await waitStatus(task, "idle");
    telegram.sendFiles(
      OWNER,
      {
        caption: "[stub:reply Got the file]",
        document: { file_id: "e2e-doc", file_name: "notes.txt", mime_type: "text/plain" },
      },
      { "e2e-doc": document },
    );
    await waitFor("the answer about the file", 60 * SECOND, async () => answered("Got the file"));
    assert.equal(await turnsDone(task), 2, "the file went into the same task");
    const prompts = stubRecords().filter((entry) => entry.kind === "prompt");
    const shown = prompts.find((entry) => entry.text.includes("Got the photo"));
    const onDisk = /\[image attachment on disk: ([^\]]+)\]/u.exec(shown?.text ?? "")?.[1];
    assert.ok(onDisk, `the photo reached the agent: ${shown?.text}`);
    assert.deepEqual(readFileSync(onDisk), photo, "the agent reads the photo Telegram gave");
    const linked = prompts.find((entry) => entry.text.includes("Got the file"));
    const link = linked?.links?.find((each) => each.name === "notes.txt");
    assert.ok(link, `the file reached the agent: ${JSON.stringify(linked)}`);
    assert.deepEqual(readFileSync(fileURLToPath(link.uri)), document);
    assert.match(linked.text, /Attached from Telegram: notes\.txt \(text\/plain, 18 bytes\)/u);
    assert.equal(
      readFileSync(stubLog, "utf8").includes(BOT_TOKEN),
      false,
      "the agent never saw the token",
    );
  });

  // A link in the working folder into task storage, where the connection
  // forms keep their files, fails at the host daemon's real-path check.
  it("sends a file the task made to Telegram, and refuses a link out of its folder or a directory", async () => {
    const bot = fixture.bot;
    const folder = repoDir("alpha");
    const secret = "e2e-storage-secret";
    const probe = path.join(path.dirname(fixture.handoff), "probe.txt");
    mkdirSync(path.dirname(probe), { recursive: true });
    writeFileSync(probe, secret);
    symlinkSync(probe, path.join(folder, "linked.txt"));
    const offer = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]),
      Buffer.from("e2e offer"),
    ]);
    writeFileSync(path.join(folder, "offer.docx"), offer);
    mkdirSync(path.join(folder, "drafts"), { recursive: true });
    const calls = () =>
      stubRecords().filter((entry) => entry.kind === "tool" && entry.name === "bot_send_file");
    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    telegram.send(
      OWNER,
      `/new ${stubCall("bot_send_file", { path: path.join(folder, "linked.txt") })}`,
    );
    const refused = await waitFor("the refused link", 60 * SECOND, async () => calls()[0] ?? null);
    assert.equal(refused.isError, true, refused.output);
    const task = (await conversations(bot.id)).find((row) => !before.has(row.threadId))?.threadId;
    assert.ok(task, "the message started a task");
    await waitStatus(task, "idle");
    telegram.send(OWNER, stubCall("bot_send_file", { path: path.join(folder, "drafts") }));
    const directory = await waitFor("the refused directory", 60 * SECOND, async () =>
      calls().length >= 2 ? calls()[1] : null,
    );
    assert.equal(directory.isError, true, directory.output);
    await waitStatus(task, "idle");
    telegram.send(
      OWNER,
      stubCall("bot_send_file", { path: path.join(folder, "offer.docx"), caption: "The offer" }),
    );
    const sent = await waitFor(
      "the file in Telegram",
      60 * SECOND,
      async () => telegram.sent("sendDocument").find((call) => call.raw?.includes(offer)) ?? null,
    );
    assert.equal(calls().length, 3, diagnose());
    assert.match(calls()[2].output, /"sent":true/u);
    const body = sent.raw.toString("latin1");
    assert.match(body, /filename="offer\.docx"/u);
    assert.match(body, new RegExp(`name="chat_id"\\r\\n\\r\\n${OWNER.id}\\r\\n`, "u"));
    assert.match(body, /name="caption"\r\n\r\nThe offer\r\n/u);
    assert.equal(
      telegram.sent("sendDocument").some((call) => call.raw?.includes(secret)),
      false,
      "the linked file was never uploaded",
    );
    assert.equal(readFileSync(stubLog, "utf8").includes(secret), false, "nor shown to the agent");
  });
});

describe("a bot's Slack app", () => {
  const slack = fakeSlack();
  const fixture = {};
  const lastOutput = (name) =>
    stubRecords()
      .filter((entry) => entry.kind === "tool" && entry.name === name)
      .at(-1)?.output ?? "";
  const posted = (text) =>
    slack.calls("chat.postMessage").some((call) => call.params.text === text);

  before(async () => {
    await slack.start(server.url);
    fixture.bot = await rpc("bots.v2.create", {
      name: "Relay",
      newChat: {
        projectId: projects.alpha,
        execution: { providerId: STUB_PROVIDER, model: STUB_MODEL, reasoningLevel: "medium" },
        permissionMode: "accept-edits",
        workplace: "folder",
      },
    });
    fixture.owner = await startConversation(fixture.bot, "[stub:reply relay-ready]");
    await waitTurns(fixture.owner, 1);
    await waitStatus(fixture.owner, "idle");
  });
  after(() => slack.stop());

  it("makes the app from the secure form, installs it on Allow and answers the owner's direct messages in Slack", async () => {
    const { bot, owner } = fixture;
    await say(owner, stubCall("bot_slack_connect", {}));
    await waitTurns(owner, 2);
    await waitStatus(owner, "idle");
    const file = /"file":"([^"]+)"/.exec(lastOutput("bot_slack_connect"))?.[1];
    assert.ok(file, diagnose());
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `SLACK_CONFIG_TOKEN='${SLACK_REFRESH}'\n`, { mode: 0o600 });
    await say(owner, stubCall("bot_slack_finish", {}));
    await waitTurns(owner, 3);
    await waitStatus(owner, "idle");
    const finished = lastOutput("bot_slack_finish");
    assert.equal(existsSync(file), false, "the form's file is removed");
    const link = new URL(
      JSON.parse(/\{.*"link".*\}/su.exec(finished)?.[0] ?? "{}").link ?? "about:",
    );
    const redirect = link.searchParams.get("redirect_uri") ?? "";
    const state = link.searchParams.get("state") ?? "";
    assert.ok(redirect.startsWith(`${SLACK_ALLOW_BASE}/slk_`) && state !== "", finished);
    const manifest = JSON.parse(slack.calls("apps.manifest.create")[0].params.manifest);
    assert.equal(manifest.settings.socket_mode_enabled, true);
    assert.deepEqual(manifest.oauth_config.redirect_urls, [redirect]);

    const page = await slack.allow(redirect, state);
    assert.equal(page.status, 200, page.body);
    assert.match(page.body, /Done: Relay is connected to Slack/u);
    await waitFor("the greeting in Slack", 60 * SECOND, async () =>
      posted("Hi! I'm Relay. Write to me here or mention me in a channel."),
    );
    await waitFor("the Socket Mode connection", 60 * SECOND, async () => slack.connected());
    assert.equal((await slack.allow(redirect, state)).status, 400, "the link works once");

    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    const ts = `${Math.floor(Date.now() / 1000)}.000100`;
    await slack.deliver({
      type: "message",
      channel_type: "im",
      channel: SLACK_DM,
      user: SLACK_OWNER,
      text: "[stub:reply Report is ready]",
      ts,
    });
    const task = await waitFor("a task of the bot from Slack", 60 * SECOND, async () => {
      const started = (await conversations(bot.id)).find((row) => !before.has(row.threadId));
      return started?.threadId ?? null;
    });
    assert.equal((await thread(task)).title, "Slack: [stub:reply Report is ready]");
    await waitFor("the answer in Slack", 60 * SECOND, async () => posted("Report is ready"));
    const answer = slack
      .calls("chat.postMessage")
      .find((call) => call.params.text === "Report is ready");
    assert.equal(answer.params.channel, SLACK_DM);
    assert.deepEqual(JSON.parse(answer.params.blocks), [
      { type: "markdown", text: "Report is ready" },
    ]);
    await waitFor("the done mark on the message", 60 * SECOND, async () =>
      slack
        .calls("reactions.add")
        .some((call) => call.params.timestamp === ts && call.params.name === "white_check_mark"),
    );

    await waitStatus(task, "idle");
    const sentBefore = slack.calls("chat.postMessage").length;
    await say(task, "[stub:reply typed in 1ma]");
    await waitTurns(task, 2);
    await waitStatus(task, "idle");
    await slack.deliver({
      type: "message",
      channel_type: "im",
      channel: SLACK_DM,
      user: SLACK_OWNER,
      text: "[stub:reply Second answer]",
      ts: `${Math.floor(Date.now() / 1000)}.000200`,
    });
    await waitFor("the second answer in Slack", 60 * SECOND, async () => posted("Second answer"));
    assert.equal(await turnsDone(task), 3, "the second message went into the same task");
    assert.deepEqual(
      slack
        .calls("chat.postMessage")
        .slice(sentBefore)
        .map((call) => call.params.text),
      ["Second answer"],
      "the turn the owner wrote in 1ma answered only in 1ma",
    );
    assert.equal(
      readFileSync(stubLog, "utf8").includes(SLACK_SECRET),
      false,
      "the agent never saw a token or secret",
    );
  });

  it("asks the owner in Slack before a command and goes on after Allow", async () => {
    // The direct message is one conversation: this goes into its task.
    await slack.deliver({
      type: "message",
      channel_type: "im",
      channel: SLACK_DM,
      user: SLACK_OWNER,
      text: "[stub:ask Build from Slack]",
      ts: `${Math.floor(Date.now() / 1000)}.000300`,
    });
    const asked = await waitFor(
      "the approval in Slack",
      60 * SECOND,
      async () =>
        slack
          .calls("chat.postMessage")
          .find((call) => (call.params.blocks ?? "").includes('"type":"actions"')) ?? null,
    );
    assert.equal(asked.params.channel, SLACK_OWNER);
    assert.equal(asked.result.channel, SLACK_DM);
    assert.match(asked.params.text, /^"Relay" asks for permission:\n/u);
    const buttons = JSON.parse(asked.params.blocks).find(
      (block) => block.type === "actions",
    ).elements;
    assert.deepEqual(
      buttons.map((button) => button.text.text),
      ["Allow", "Deny"],
    );
    await slack.press(SLACK_OWNER, SLACK_DM, asked.result.ts, buttons[0].action_id);
    const decided = await waitFor(
      "the task to go on",
      60 * SECOND,
      async () =>
        stubRecords().find(
          (entry) => entry.kind === "asked" && entry.title === "Build from Slack",
        ) ?? null,
    );
    assert.equal(decided.outcome?.optionId, "allow", "Allow in Slack allowed the command");
    const updated = await waitFor(
      "the approval closed in Slack",
      60 * SECOND,
      async () => slack.calls("chat.update").at(-1)?.params ?? null,
    );
    assert.equal(updated.ts, asked.result.ts);
    assert.equal(updated.text, `${asked.params.text}\n\n✓ Allowed by Owner`);
    assert.equal(updated.blocks.includes('"type":"actions"'), false, "the buttons are gone");
  });

  it("lets a colleague ask for access, the owner allows it in Slack, and hands their message over as theirs", async () => {
    const now = () =>
      `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1000).padStart(6, "0")}`;
    await slack.deliver({
      type: "message",
      channel_type: "im",
      channel: SLACK_PERSON_DM,
      user: SLACK_PERSON,
      text: "[stub:reply not for strangers]",
      ts: now(),
    });
    const note = await waitFor(
      "the note to the stranger",
      60 * SECOND,
      async () =>
        slack.calls("chat.postMessage").find((call) => call.params.channel === SLACK_PERSON_DM) ??
        null,
    );
    assert.equal(note.params.text, "Only people Owner added can ask me.");
    await slack.press(SLACK_PERSON, SLACK_PERSON_DM, note.result.ts, "a:ask");
    const asked = await waitFor(
      "the request to the owner",
      60 * SECOND,
      async () =>
        slack
          .calls("chat.postMessage")
          .find((call) => (call.params.text ?? "").includes('asks to talk to "Relay"')) ?? null,
    );
    assert.equal(asked.params.channel, SLACK_OWNER);
    assert.match(asked.params.text, /^Eve \(@eve\) asks to talk to "Relay"\. /u);
    const [allow] = JSON.parse(asked.params.blocks).find(
      (block) => block.type === "actions",
    ).elements;
    // Only the owner decides.
    await slack.press(SLACK_PERSON, asked.result.channel, asked.result.ts, allow.action_id);
    await slack.press(SLACK_OWNER, asked.result.channel, asked.result.ts, allow.action_id);
    await waitFor("the access given in Slack", 60 * SECOND, async () =>
      posted("Owner gave you access. Go ahead."),
    );
    assert.equal(
      stubRecords().some(
        (entry) => entry.kind === "prompt" && entry.text.includes("not for strangers"),
      ),
      false,
      "a stranger's message reached no task",
    );
    await slack.deliver({
      type: "message",
      channel_type: "im",
      channel: SLACK_PERSON_DM,
      user: SLACK_PERSON,
      text: "[stub:reply Hello Eve]",
      ts: now(),
    });
    await waitFor("the answer to the colleague", 60 * SECOND, async () => posted("Hello Eve"));
    const answer = slack.calls("chat.postMessage").find((call) => call.params.text === "Hello Eve");
    assert.equal(answer.params.channel, SLACK_PERSON_DM);
    const prompt = stubRecords().find(
      (entry) => entry.kind === "prompt" && entry.text.includes("[stub:reply Hello Eve]"),
    );
    assert.match(prompt.text, /from Eve \(@eve\), message .*they are not the owner/su);
    assert.match(prompt.text, /\n<<<\n\[stub:reply Hello Eve\]\n>>>/u);
  });

  it("joins a channel thread on a mention, answers in it and takes its replies without one", async () => {
    const { bot } = fixture;
    const channel = "C0E2E";
    const now = () =>
      `${Math.floor(Date.now() / 1000)}.${String(Date.now() % 1000).padStart(6, "0")}`;
    const before = new Set((await conversations(bot.id)).map((row) => row.threadId));
    const root = now();
    await slack.deliver({
      type: "message",
      channel_type: "channel",
      channel,
      user: SLACK_OWNER,
      text: `<@${SLACK_BOT_USER}> [stub:reply In the thread]`,
      ts: root,
    });
    const task = await waitFor("a task of the bot from the channel", 60 * SECOND, async () => {
      const started = (await conversations(bot.id)).find((row) => !before.has(row.threadId));
      return started?.threadId ?? null;
    });
    await waitFor("the answer in the thread", 60 * SECOND, async () => posted("In the thread"));
    const answer = slack
      .calls("chat.postMessage")
      .find((call) => call.params.text === "In the thread");
    assert.equal(answer.params.channel, channel);
    assert.equal(answer.params.thread_ts, root);
    await waitStatus(task, "idle");
    await slack.deliver({
      type: "message",
      channel_type: "channel",
      channel,
      user: SLACK_OWNER,
      text: "[stub:reply Followed up]",
      ts: now(),
      thread_ts: root,
    });
    await waitFor("the reply's answer in the thread", 60 * SECOND, async () =>
      posted("Followed up"),
    );
    assert.equal(await turnsDone(task), 2, "the reply went into the same task");
    const followed = slack
      .calls("chat.postMessage")
      .find((call) => call.params.text === "Followed up");
    assert.equal(followed.params.thread_ts, root);
    const prompt = stubRecords().find(
      (entry) => entry.kind === "prompt" && entry.text.includes("[stub:reply In the thread]"),
    );
    assert.match(prompt.text, /\[Slack public channel <#C0E2E>, in a thread, from the owner/u);
  });

  // The direct message is one conversation: the file goes into its task.
  it("hands the files of a Slack message to the task, readable on disk", async () => {
    const document = Buffer.from("e2e slack document");
    const shared = slack.share("F0E2EDOC", "brief.txt", "text/plain", document);
    const missing = { id: "F0E2EGONE", name: "gone.txt" };
    await slack.deliver({
      type: "message",
      subtype: "file_share",
      channel_type: "im",
      channel: SLACK_DM,
      user: SLACK_OWNER,
      text: "[stub:reply Got the brief]",
      files: [shared, missing],
      ts: `${Math.floor(Date.now() / 1000)}.000900`,
    });
    await waitFor("the answer about the brief", 60 * SECOND, async () => posted("Got the brief"));
    const linked = stubRecords().find(
      (entry) => entry.kind === "prompt" && entry.text.includes("Got the brief"),
    );
    const link = linked?.links?.find((each) => each.name === "brief.txt");
    assert.ok(link, `the file reached the agent: ${JSON.stringify(linked)}`);
    assert.deepEqual(readFileSync(fileURLToPath(link.uri)), document);
    assert.match(linked.text, /Attached from Slack: brief\.txt \(text\/plain, 18 bytes\)/u);
    assert.match(linked.text, /Not attached: gone\.txt\. Slack did not give the file/u);
    assert.ok(
      posted("Couldn't get the file. Please send it again."),
      "the owner was told about the missing file",
    );
    assert.deepEqual(
      slack.downloads().map((each) => each.id),
      ["F0E2EDOC"],
      "only the file Slack described was fetched",
    );
    assert.equal(
      readFileSync(stubLog, "utf8").includes(SLACK_SECRET),
      false,
      "the agent never saw a token or secret",
    );
  });

  it("sends a file the task made into the owner's direct messages", async () => {
    const report = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]),
      Buffer.from("e2e report"),
    ]);
    const file = path.join(repoDir("alpha"), "report.docx");
    writeFileSync(file, report);
    await slack.deliver({
      type: "message",
      channel_type: "im",
      channel: SLACK_DM,
      user: SLACK_OWNER,
      text: stubCall("bot_send_file", { path: file, caption: "The report" }),
      ts: `${Math.floor(Date.now() / 1000)}.000950`,
    });
    const done = await waitFor(
      "the file in Slack",
      60 * SECOND,
      async () => slack.calls("files.completeUploadExternal").at(-1) ?? null,
    );
    assert.equal(done.params.channel_id, SLACK_DM);
    assert.equal(done.params.initial_comment, "The report");
    const [uploaded] = JSON.parse(done.params.files);
    assert.equal(uploaded.title, "report.docx");
    assert.deepEqual(
      slack.uploads().find((each) => each.id === uploaded.id)?.bytes,
      report,
      "Slack got the file's bytes",
    );
    await waitFor("the tool's answer", 60 * SECOND, async () =>
      lastOutput("bot_send_file").includes(
        `"name":"report.docx","bytes":${report.length},"to":"slack"`,
      ),
    );
  });
});

describe("1ma-sidebar with the bots block", () => {
  const fixture = {};
  let browser;

  before(async () => {
    // Earlier scenarios left bots behind; the layout checks need their own.
    const { bots } = await rpc("bots.v1.list", {});
    await Promise.all(bots.map((bot) => rpc("bots.v1.remove", { botId: bot.id })));
    fixture.visible = await createBot("Visual Bot", {
      role: "Researcher",
      capabilities: ["dev"],
      // A look that moves, so the face test sees the plugin's styles applied.
      look: { shape: "circle", expression: "proud", color: "#3b93f0", motion: "calm" },
    });
    fixture.hidden = await createBot("Hidden Bot", { role: "Sleeper" });
    fixture.plain = regularThread(projects.alpha, "Regular thread");
    fixture.parent = regularThread(projects.alpha, "Stock parent");
    fixture.parentChild = regularThread(projects.alpha, "Stock child", "[stub:reply child]", [
      "--parent-thread",
      fixture.parent,
    ]);
    // Two open children with a child each: whichever the list shows first is
    // an open child with a sibling below it.
    fixture.treeRoot = regularThread(projects.alpha, "Tree root");
    fixture.treeMids = ["Tree mid one", "Tree mid two"].map((title) =>
      regularThread(projects.alpha, title, "[stub:reply mid]", [
        "--parent-thread",
        fixture.treeRoot,
      ]),
    );
    fixture.treeLeaves = fixture.treeMids.map((mid, index) =>
      regularThread(projects.alpha, `Tree leaf ${index + 1}`, "[stub:reply leaf]", [
        "--parent-thread",
        mid,
      ]),
    );
    fixture.v1 = await startConversation(fixture.visible, "[stub:reply v1]", projects.alpha);
    fixture.v2 = await startConversation(fixture.visible, "[stub:reply v2]", projects.alpha);
    fixture.h1 = await startConversation(fixture.hidden, "[stub:reply h1]", projects.beta);
    await rename(fixture.v1, "Bot conversation one");
    await rename(fixture.v2, "Bot conversation two");
    await rename(fixture.h1, "Hidden bot conversation");
    await Promise.all(
      [
        fixture.plain,
        fixture.parent,
        fixture.parentChild,
        fixture.treeRoot,
        ...fixture.treeMids,
        ...fixture.treeLeaves,
        fixture.v1,
        fixture.v2,
        fixture.h1,
      ].map((id) => waitTurns(id, 1)),
    );
    const detail = await rpc("bots.v1.get", { botId: fixture.hidden.id });
    await rpc("bots.v1.update", {
      botId: fixture.hidden.id,
      expectedRevision: detail.revision,
      hidden: true,
    });
    assert.deepEqual(await selectSidebar(), {
      provider: "1ma-sidebar/thread-list",
      mode: "project",
    });
    browser = await launch();
  });

  after(async () => {
    await browser?.close();
  });

  for (const theme of ["light", "dark"]) {
    it(`shows the bots above the projects in the ${theme} theme`, async () => {
      const { context, page, problems } = await openApp(browser, theme);
      try {
        await waitDrawn(page, threadLink(page, fixture.plain), "plain-thread");
        await expandBot(page, "Visual Bot");
        await threadLink(page, fixture.v1).waitFor({ timeout: 30 * SECOND });
        await screenshot(page, `sidebar-${theme}`);

        assert.equal(
          await page.evaluate(() => document.documentElement.classList.contains("dark")),
          theme === "dark",
          "the theme the screenshot shows",
        );

        const layout = await groupsOf(
          page,
          ["Bots", "Alpha", "Beta"],
          [fixture.v1, fixture.v2, fixture.plain, fixture.h1],
        );
        assert.deepEqual(layout.order, ["Bots", "Alpha", "Beta"], "the bots block is on top");
        assert.deepEqual(layout.groupOf, {
          [fixture.v1]: "Bots",
          [fixture.v2]: "Bots",
          [fixture.plain]: "Alpha",
          [fixture.h1]: "Beta",
        });
        const [afterBots, betweenProjects] = await Promise.all([
          gapAbove(page, "Alpha"),
          gapAbove(page, "Beta"),
        ]);
        assert.ok(
          Math.abs(afterBots - betweenProjects) <= 2,
          `the bots block ends with the gap between project groups (${afterBots}px vs ${betweenProjects}px)`,
        );
        const botScope = `[data-bot-id="${fixture.visible.id}"]`;
        assert.deepEqual(
          await counts(page, {
            v1InBot: [botScope, fixture.v1],
            v2InBot: [botScope, fixture.v2],
            v1Drawn: ["body", fixture.v1],
            v2Drawn: ["body", fixture.v2],
          }),
          { v1InBot: 1, v2InBot: 1, v1Drawn: 1, v2Drawn: 1 },
        );
        assert.equal(
          await page.getByText("Hidden Bot", { exact: true }).count(),
          0,
          "the hidden bot is absent",
        );

        const botName = page.locator(`[data-bot-id="${fixture.visible.id}"] .bb-thread-title`, {
          hasText: "Visual Bot",
        });
        const rowTitle = page.locator(".bb-thread-title", { hasText: "Regular thread" });
        const [nameFont, titleFont] = await Promise.all([fontOf(botName), fontOf(rowTitle)]);
        assert.ok(nameFont.length > 0);
        assert.equal(nameFont, titleFont, "a bot name uses the font of a thread row title");
        assert.deepEqual(problems, []);
      } finally {
        await context.close();
      }
    });
  }

  it("draws the short top list without the icon rail or More, the rest switched on in Settings", async () => {
    const { context, page, problems } = await openApp(browser, "light");
    try {
      const list = page.getByTestId("sidebar-navigation-list");
      await waitDrawn(page, list, "top-list");
      assert.equal(await page.getByTestId("app-nav-rail").count(), 0, "no icon rail");
      assert.equal(
        await page
          .locator("[data-sidebar-navigation-placement]")
          .first()
          .getAttribute("data-sidebar-navigation-placement"),
        "list",
      );
      assert.deepEqual(
        await list
          .getByTestId("sidebar-navigation-destinations")
          .locator("[data-sidebar-navigation-item]")
          .evaluateAll((rows) =>
            rows.map((row) => row.getAttribute("data-sidebar-navigation-item")),
          ),
        ["__bb__/new-thread", "__bb__/search-threads"],
        "only New task and Search tasks are rows",
      );
      assert.equal(
        await list.getByRole("button", { name: /^More\b/ }).count(),
        0,
        "no More row in the sidebar navigation",
      );
      const settings = page
        .locator('[data-footer-item="builtin:settings"]')
        .getByRole("link", { name: /^Settings\b/ });
      await settings.waitFor({ state: "visible", timeout: 10 * SECOND });
      assert.equal(await settings.count(), 1, "Settings is a link in the sidebar footer");
      assert.ok(await settings.isVisible(), "Settings stays one click away");
      await screenshot(page, "navigation-top-list");

      await list
        .locator('[data-sidebar-navigation-item="__bb__/search-threads"]')
        .getByRole("button")
        .first()
        .click({ button: "right" });
      await page.getByRole("menuitem", { name: "Sidebar settings…" }).click();
      await page.waitForURL(/\/settings\/appearance#sidebar-navigation$/, {
        timeout: 10 * SECOND,
      });
      const navigationSettings = page.locator("#sidebar-navigation");
      await navigationSettings.waitFor({ state: "visible", timeout: 10 * SECOND });
      const shown = async (name) =>
        navigationSettings.getByRole("switch", { name }).getAttribute("aria-checked");
      assert.equal(await shown(/^Show Search \w+ in sidebar$/), "true", "Search is on");
      assert.equal(await shown("Show Plugins in sidebar"), "false", "Plugins starts off");
      assert.equal(await shown("Show Skills in sidebar"), "false", "Skills starts off");
      await screenshot(page, "navigation-settings");
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
  });

  // The controls beside the Mac window's buttons, left to right and level.
  function assertOneRow(row) {
    for (const [index, [name, box]] of row.entries()) {
      if (index === 0) continue;
      const [before, left] = row[index - 1];
      assert.ok(left.x + left.width <= box.x, `${name} starts after ${before}`);
      assert.ok(
        Math.abs(left.y + left.height / 2 - (box.y + box.height / 2)) <= 1,
        `${name} is level with ${before}`,
      );
    }
  }

  // With the sidebar folded, the page title and the first tab of a panel over
  // the whole width start right after the sidebar button. In full screen bb's
  // frame still leaves the place of the window's buttons free, so there the
  // tab only has to clear the button.
  async function checkFoldedMacCorner(page, name, { toggle, first, framed }) {
    await threadLink(page, fixture.plain).click();
    await page.waitForURL(new RegExp(fixture.plain), { timeout: 10 * SECOND });
    await toggle.click();
    await page
      .getByRole("group", { name: "1ma server" })
      .waitFor({ state: "hidden", timeout: 10 * SECOND });
    await waitFor(
      `the page title right of the sidebar button (${name})`,
      10 * SECOND,
      async () => {
        const button = await boxOf(toggle);
        const gap = (await pageTitleLeft(page)) - (button.x + button.width);
        return gap >= 0 && gap <= 48;
      },
      250,
    );
    await screenshot(page, `${name}-collapsed`);

    const panel = page.getByTestId("thread-secondary-panel-top-chrome");
    const firstTab = panel.getByRole("button", { name: "Show task info panel" });
    await page.getByRole("button", { name: /^Show right panel/ }).click();
    await panel.getByRole("button", { name: /^Full Screen/ }).click();
    for (const size of ["window", "full-screen"]) {
      if (size === "full-screen") {
        await page.evaluate(() => window.enterFullScreen());
        await waitFor(
          `the controls in the corner (${name})`,
          10 * SECOND,
          async () => (await boxOf(first)).x < MAC_WINDOW_BUTTONS.x,
          250,
        );
      }
      // A trial click waits until the tab stands still and nothing covers it.
      await firstTab.click({ trial: true, timeout: 10 * SECOND });
      const button = await boxOf(toggle);
      const gap = (await boxOf(firstTab)).x - (button.x + button.width);
      const most = framed && size === "full-screen" ? Infinity : 48;
      assert.ok(gap >= 0 && gap <= most, `the first panel tab starts ${gap}px after (${size})`);
      await screenshot(page, `${name}-panel-${size}`);
    }
  }

  // No strips of window around the app on a Mac.
  it("fills the Mac app's window to its edges, its controls in one row", async () => {
    const { context, page, problems } = await openApp(browser, "dark", { inMacApp: true });
    try {
      await waitDrawn(page, threadLink(page, fixture.plain), "mac-top-list");
      const sidebar = page.locator('[data-side="left"] [data-sidebar="panel"]');
      const toggle = page.getByTestId("app-desktop-sidebar-trigger").getByRole("button");
      const servers = page.getByRole("group", { name: "1ma server" });
      const back = sidebar.getByRole("button", { name: /^Go back/ });
      await waitDrawn(page, servers, "mac-top-list-servers");
      await screenshot(page, "mac-top-list");

      const { x, y, height } = await boxOf(sidebar);
      assert.deepEqual(
        { x, y, height },
        { x: 0, y: 0, height: VIEWPORT.height },
        "the sidebar runs from edge to edge",
      );
      const row = [
        ["window buttons", MAC_WINDOW_BUTTONS],
        ["sidebar button", await boxOf(toggle)],
        ["servers", await boxOf(servers)],
        ["back", await boxOf(back)],
        ["forward", await boxOf(sidebar.getByRole("button", { name: /^Go forward/ }))],
      ];
      assertOneRow(row);
      const rowEnd = Math.max(...row.map(([, box]) => box.y + box.height));
      const newTask = page.locator('[data-sidebar-navigation-item="__bb__/new-thread"]');
      assert.ok((await boxOf(newTask)).y >= rowEnd, "New task has its own row below");

      // As narrow as it could be with bb's frame before the servers went away:
      // the frame put the list 8px to the right.
      const narrow = Math.ceil((await boxOf(servers)).width) + 192;
      const edge = page.getByTestId("app-sidebar-resize-handle");
      await edge.hover();
      const grip = await boxOf(edge);
      const { width } = await boxOf(sidebar);
      await page.mouse.down();
      await page.mouse.move(grip.x + grip.width / 2 + narrow - width, grip.y + grip.height / 2, {
        steps: 4,
      });
      await waitFor(
        `the ${narrow}px sidebar`,
        10 * SECOND,
        async () => Math.abs((await boxOf(sidebar)).width - narrow) <= 1,
        250,
      );
      await page.mouse.up();
      await servers.waitFor({ timeout: 10 * SECOND });
      await screenshot(page, "mac-top-list-narrow");
      const switchBox = await boxOf(servers);
      assert.ok(
        switchBox.x + switchBox.width <= (await boxOf(back)).x,
        "back starts after the servers in a narrow sidebar",
      );

      await checkFoldedMacCorner(page, "mac-top-list", { toggle, first: toggle, framed: false });
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
  });

  // Beside the icon rail bb's window frame stays. Without
  // its title strip the rail's edge ran up through the window's buttons.
  it("keeps the window frame around the icon rail in the Mac app", async () => {
    await selectNavigation("rail");
    const { context, page, problems } = await openApp(browser, "dark", { inMacApp: true });
    try {
      await waitDrawn(page, threadLink(page, fixture.plain), "mac-rail");
      const servers = page.getByRole("group", { name: "1ma server" });
      await waitDrawn(page, servers, "mac-rail-servers");
      await screenshot(page, "mac-rail");

      const sidebar = await boxOf(page.locator('[data-side="left"] [data-sidebar="panel"]'));
      assert.ok(
        sidebar.y >= MAC_WINDOW_BUTTONS.y + MAC_WINDOW_BUTTONS.height,
        `the sidebar starts at ${sidebar.y}px, below the window's buttons`,
      );
      const pageCard = await boxOf(page.locator('[data-sidebar="inset-edge"]'));
      assert.equal(pageCard.y, sidebar.y, "the page starts level with the sidebar");
      assert.ok(sidebar.y + sidebar.height < VIEWPORT.height, "a strip below the sidebar");
      assert.ok(pageCard.y + pageCard.height < VIEWPORT.height, "a strip below the page");
      assert.ok(pageCard.x + pageCard.width < VIEWPORT.width, "a strip right of the page");

      const strip = page.getByTestId("app-window-title-bar");
      const toggle = strip.getByRole("button", { name: /^Toggle sidebar/ });
      const back = strip.getByRole("button", { name: /^Go back/ });
      const row = [
        ["window buttons", MAC_WINDOW_BUTTONS],
        ["back", await boxOf(back)],
        ["forward", await boxOf(strip.getByRole("button", { name: /^Go forward/ }))],
        ["sidebar button", await boxOf(toggle)],
        ["servers", await boxOf(servers)],
      ];
      assertOneRow(row);
      for (const [name, box] of row) {
        assert.ok(box.y + box.height <= sidebar.y, `${name} is inside the title strip`);
      }

      await checkFoldedMacCorner(page, "mac-rail", { toggle, first: back, framed: true });
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
      await selectNavigation("top-list");
    }
  });

  it("draws a bot like bb's parent thread and the block header like a project header", async () => {
    const { context, page, problems } = await openApp(browser, "dark");
    try {
      await waitDrawn(page, threadLink(page, fixture.parentChild), "stock-child");
      await expandBot(page, "Visual Bot");
      await threadLink(page, fixture.v1).waitFor({ timeout: 30 * SECOND });
      // The row itself, not the project group around it, which is a rename
      // row too.
      const stockRow = page.locator("[data-sidebar-rename-row].group\\/thread-row", {
        has: threadLink(page, fixture.parent),
      });
      const botRow = page.locator(`[data-bot-id="${fixture.visible.id}"] [data-1ma-bot-row]`);
      const clip = async (top, bottom) => {
        const [a, b] = [await top.first().boundingBox(), await bottom.first().boundingBox()];
        return { x: 48, y: a.y - 8, width: 272, height: b.y + b.height - a.y + 16 };
      };

      await stockRow.hover();
      const stock = await parentRowGeometry(page, {
        row: stockRow,
        title: stockRow.locator(".bb-thread-title"),
        chevron: stockRow.getByRole("button", {
          name: "Collapse Stock parent tasks",
          exact: true,
        }),
        child: threadLink(page, fixture.parentChild),
      });
      await page.screenshot({
        path: `${screenshotDir}/compare-stock-parent-hover.png`,
        clip: await clip(stockRow, threadLink(page, fixture.parentChild)),
      });

      await botRow.hover();
      const bot = await parentRowGeometry(page, {
        row: botRow,
        title: botRow.locator(".bb-thread-title"),
        chevron: botRow.getByRole("button", {
          name: "Collapse Visual Bot tasks",
          exact: true,
        }),
        child: threadLink(page, fixture.v1),
      });
      await page.screenshot({
        path: `${screenshotDir}/compare-bot-hover.png`,
        clip: await clip(botRow, threadLink(page, fixture.v2)),
      });

      assert.ok(
        Math.abs(bot.chevronAfterTitle - stock.chevronAfterTitle) <= 1,
        JSON.stringify({ bot, stock }),
      );
      assert.deepEqual(bot.chevronSize, stock.chevronSize, "the chevron is bb's");
      assert.equal(
        bot.background,
        stock.background,
        "a hovered bot row is highlighted like a thread row",
      );
      assert.ok(Math.abs(bot.childIndent - stock.childIndent) <= 1, JSON.stringify({ bot, stock }));
      assert.equal(
        bot.childPadding,
        stock.childPadding,
        "conversations are indented as sub-threads",
      );
      assert.notEqual(stock.guide, null, "the stock parent draws a guide line");
      assert.equal(bot.guide, stock.guide, "the guide line sits where bb draws it");

      const projectNew = page.getByRole("button", { name: "New task in Alpha", exact: true });
      const [stockIcon, botIcon, headerIcon] = await Promise.all([
        iconOf(projectNew),
        iconOf(page.getByRole("link", { name: "New task with Visual Bot", exact: true })),
        iconOf(page.getByRole("button", { name: "New bot or section", exact: true })),
      ]);
      assert.ok(stockIcon !== null);
      assert.equal(botIcon, stockIcon, "the bot's + is bb's new-thread icon");
      assert.equal(headerIcon, stockIcon, "the Bots header's + is bb's new-thread icon");

      const botsHeader = page.getByText("Bots", { exact: true }).first();
      const alphaHeader = page.getByText("Alpha", { exact: true }).first();
      await botsHeader.hover();
      await page.screenshot({
        path: `${screenshotDir}/compare-bots-header-hover.png`,
        clip: await clip(botsHeader, botsHeader),
      });
      await alphaHeader.hover();
      await page.screenshot({
        path: `${screenshotDir}/compare-project-header-hover.png`,
        clip: await clip(alphaHeader, alphaHeader),
      });

      await botRow.hover();
      await page.getByRole("button", { name: "Visual Bot actions", exact: true }).click();
      await page.getByRole("menuitem", { name: "Bot settings" }).click();
      await page.locator("ul li button", { hasText: "Visual Bot" }).first().click();
      await page
        .getByText("Instructions", { exact: true })
        .first()
        .waitFor({ timeout: 30 * SECOND });
      await screenshot(page, "bot-settings-page");
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
  });

  // Owner, 11.12.2026: a pinned parent stays pinned, and what scrolls under it
  // must not show through its rounded corners. The selected child is half
  // under the pinned row, so a corner that lets it through has its tint.
  for (const theme of ["light", "dark"]) {
    it(`covers what scrolls under a pinned parent row, corners included, in the ${theme} theme`, async () => {
      const { context, page, problems } = await openApp(browser, theme);
      try {
        await waitDrawn(page, threadLink(page, fixture.parentChild), "stock-child");
        await threadLink(page, fixture.parentChild).click();
        await page.setViewportSize({ width: VIEWPORT.width, height: 300 });
        await page.mouse.move(VIEWPORT.width - 10, 10);
        const tier = page.locator('[data-sidebar-sticky-tier="parent"]', {
          has: threadLink(page, fixture.parent),
        });
        const placed = await tier.first().evaluate((element, childId) => {
          const child = document
            .querySelector(`a[data-sidebar-thread-id="${childId}"]`)
            .closest("[data-sidebar-rename-row]");
          let scroller = element.parentElement;
          while (
            scroller !== null &&
            !(
              scroller.scrollHeight > scroller.clientHeight &&
              /auto|scroll/.test(getComputedStyle(scroller).overflowY)
            )
          ) {
            scroller = scroller.parentElement;
          }
          if (scroller === null) return { scroller: false };
          const view = scroller.getBoundingClientRect().top;
          const top = Number.parseFloat(getComputedStyle(element).top);
          const height = element.getBoundingClientRect().height;
          const before = child.getBoundingClientRect();
          scroller.scrollTo({
            top: scroller.scrollTop + before.top - (view + top + height - before.height / 2),
            behavior: "instant",
          });
          const box = element.getBoundingClientRect();
          const after = child.getBoundingClientRect();
          return {
            scroller: true,
            pinnedAt: Math.round(box.top - view - top),
            childUnder: after.top < box.bottom && after.bottom > box.bottom,
            box: { x: box.x, y: box.y, width: box.width, height: box.height },
          };
        }, fixture.parentChild);
        assert.equal(placed.scroller, true, "the sidebar scrolls at this height");
        assert.equal(placed.pinnedAt, 0, "the parent row is pinned");
        assert.equal(placed.childUnder, true, "the selected child is half under the pinned row");
        const { box } = placed;
        await page.screenshot({
          path: `${screenshotDir}/pinned-parent-${theme}.png`,
          clip: { x: box.x - 8, y: box.y - 8, width: box.width + 16, height: box.height + 40 },
        });
        const bottom = Math.floor(box.y + box.height) - 1;
        const row = await pixelAt(page, Math.round(box.x + box.width / 2), bottom);
        const corners = {
          left: await pixelAt(page, Math.ceil(box.x), bottom),
          right: await pixelAt(page, Math.floor(box.x + box.width) - 1, bottom),
        };
        assert.deepEqual(
          corners,
          { left: row, right: row },
          "the pinned row's bottom corners show the sidebar, not the row under them",
        );
        assert.deepEqual(problems, []);
      } finally {
        await context.close();
      }
    });
  }

  // Owner, 22.12.2026: the state on a folded bot's face stood on a white disc
  // while the row was hovered or selected. It stands in a notch of the face, so
  // the row shows around it, whatever colour the row has.
  for (const theme of ["light", "dark"]) {
    it(`shows the row around a folded bot's state in the ${theme} theme`, async () => {
      // Folded through the CLI: a click is saved a moment later, and closing the
      // page before that would leave the bot folded for the tests after this one.
      const foldedBefore = foldedBots();
      setFoldedBots([...new Set([...foldedBefore, fixture.visible.id])]);
      const { context, page, problems } = await openApp(browser, theme);
      try {
        await waitDrawn(page, threadLink(page, fixture.plain), "plain-thread");
        const row = page.locator(`[data-bot-id="${fixture.visible.id}"] [data-1ma-bot-row]`);
        await row.locator("[data-1ma-bot-status-badge]").waitFor({ timeout: 10 * SECOND });
        const [rowBox, face] = await Promise.all([
          row.boundingBox(),
          row.locator("[data-1ma-bot-avatar]").boundingBox(),
        ]);
        const x = Math.round(face.x);
        const y = Math.round(face.y);
        const look = async (state) => {
          await page.screenshot({
            path: `${screenshotDir}/bot-state-${state}-${theme}.png`,
            clip: { x: rowBox.x, y: rowBox.y - 8, width: rowBox.width, height: rowBox.height + 16 },
          });
          return {
            row: await pixelAt(page, Math.round(rowBox.x) + 3, y + 16),
            // Beside the state's dot, where the round face would be.
            notch: await pixelAt(page, x + 25, y + 24),
            face: await pixelAt(page, x + 16, y + 27),
          };
        };
        await page.mouse.move(VIEWPORT.width - 10, 10);
        const rest = await look("rest");
        await row.hover();
        const hover = await look("hover");

        assert.notDeepEqual(hover.row, rest.row, "a hovered row has its own colour");
        assert.deepEqual(rest.notch, rest.row, "at rest the row shows around the state");
        assert.deepEqual(hover.notch, hover.row, "hovered, the row shows around the state");
        assert.notDeepEqual(hover.face, hover.row, "the rest of the face is drawn");
        assert.deepEqual(problems, []);
      } finally {
        await context.close();
        setFoldedBots(foldedBefore);
      }
      assert.deepEqual(foldedBots(), foldedBefore, "the bot is left as it was found");
    });
  }

  // Owner, 11.12.2026: tree rows hang from their parent's line as in t3. A
  // child row starts right of the line, each child joins it with a rounded
  // branch at its middle, and the line stops at the last child. The selected
  // stock child is the last one; a bot's first conversation is not.
  for (const device of Object.keys(DEVICES)) {
    for (const theme of ["light", "dark"]) {
      it(`hangs tree rows from their parent's line on a ${device} in the ${theme} theme`, async () => {
        const context = await browser.newContext({ ...DEVICES[device], colorScheme: theme });
        const page = await context.newPage();
        const problems = [];
        page.on("pageerror", (error) => problems.push(error.message));
        try {
          await page.goto(
            `${server.url}/projects/${projects.alpha}/threads/${fixture.parentChild}`,
          );
          await page
            .getByRole("button", { name: "Skip setup" })
            .click({ timeout: 20 * SECOND })
            .catch(() => {});
          if (device === "phone") {
            await page
              .getByRole("button", { name: /^toggle sidebar/i })
              .first()
              .click();
          }
          await waitDrawn(page, threadLink(page, fixture.parentChild), `tree-${device}-${theme}`);
          await expandBot(page, "Visual Bot");
          await threadLink(page, fixture.v2).waitFor({ timeout: 30 * SECOND });
          await page.mouse.move(0, 0);
          const tree = await page.evaluate(
            ({ parent, child, v1, v2, botId }) => {
              const rect = (element) => {
                const { left, right, top, bottom } = element.getBoundingClientRect();
                return { left, right, top, bottom };
              };
              const rowOf = (id) =>
                document
                  .querySelector(`a[data-sidebar-thread-id="${id}"]`)
                  .closest(".bb-sidebar-hover-actions-row");
              const of = (row) => {
                const branch = row.querySelector(":scope > [data-sidebar-tree-branch]");
                return {
                  row: rect(row),
                  kind: branch?.getAttribute("data-sidebar-tree-branch") ?? null,
                  branch: branch ? rect(branch) : null,
                  fill: getComputedStyle(row).backgroundColor,
                };
              };
              return {
                parent: rect(rowOf(parent)),
                bot: rect(document.querySelector(`[data-bot-id="${botId}"] [data-1ma-bot-row]`)),
                child: of(rowOf(child)),
                conversations: [v1, v2].map((id) => of(rowOf(id))),
              };
            },
            {
              parent: fixture.parent,
              child: fixture.parentChild,
              v1: fixture.v1,
              v2: fixture.v2,
              botId: fixture.visible.id,
            },
          );
          await page.screenshot({
            path: `${screenshotDir}/tree-${device}-${theme}.png`,
            clip: {
              x: tree.parent.left,
              y: Math.min(tree.parent.top, tree.bot.top) - 8,
              width: tree.parent.right - tree.parent.left,
              height:
                Math.max(tree.child.row.bottom, ...tree.conversations.map((c) => c.row.bottom)) -
                Math.min(tree.parent.top, tree.bot.top) +
                16,
            },
          });
          const { child } = tree;
          const [first, last] = [...tree.conversations].sort((a, b) => a.row.top - b.row.top);
          const step = (row, parent) => Math.round(row.left - parent.left);
          assert.notEqual(child.fill, first.fill, "the stock child is the open task, filled");
          assert.deepEqual(
            {
              child: [step(child.row, tree.parent), child.kind],
              first: [step(first.row, tree.bot), first.kind],
              last: [step(last.row, tree.bot), last.kind],
            },
            { child: [24, "last"], first: [24, "through"], last: [24, "last"] },
            "children start one step right of their parent and only the last one ends the line",
          );
          for (const { row, branch } of [child, first, last]) {
            assert.equal(
              Math.round(branch.right),
              Math.round(row.left),
              "the branch meets the row's left edge",
            );
          }

          // The line is the branch's left edge. It runs from the top of a
          // last child down to its middle and no further; past a child that
          // is not the last, it goes on.
          const lineX = (entry) => Math.round(entry.branch.left);
          const empty = async (entry, y) => pixelAt(page, lineX(entry) - 4, y);
          const childTop = Math.round(child.row.top) + 2;
          const childBelow = Math.round(child.row.bottom) - 3;
          assert.notDeepEqual(
            await pixelAt(page, lineX(child), childTop),
            await empty(child, childTop),
            "the line reaches the last child",
          );
          assert.deepEqual(
            await pixelAt(page, lineX(child), childBelow),
            await empty(child, childBelow),
            "the line stops at the last child's middle",
          );
          const firstBelow = Math.round(first.row.bottom) - 3;
          assert.notDeepEqual(
            await pixelAt(page, lineX(first), firstBelow),
            await empty(first, firstBelow),
            "the line goes on past a child that is not the last",
          );
          const middle = Math.round((child.row.top + child.row.bottom) / 2);
          assert.deepEqual(
            await pixelAt(page, Math.round(child.row.left) + 2, middle),
            await pixelAt(page, Math.round(child.row.left) + 6, middle),
            "the selected child's fill starts at its left edge: no line runs inside it",
          );

          // Past an open child that is not the last, the line runs down to
          // the bottom pixel of that child's last row and on into the next
          // child's branch, with no pixel missing.
          const tops = await Promise.all(
            fixture.treeMids.map((id) =>
              threadLink(page, id).evaluate(
                (link) => link.closest(".bb-sidebar-hover-actions-row").getBoundingClientRect().top,
              ),
            ),
          );
          const open = tops[0] < tops[1] ? 0 : 1;
          await threadLink(page, fixture.treeLeaves[open]).scrollIntoViewIfNeeded();
          const subtree = await page.evaluate(
            ({ mid, leaf, next }) => {
              const rowOf = (id) =>
                document
                  .querySelector(`a[data-sidebar-thread-id="${id}"]`)
                  .closest(".bb-sidebar-hover-actions-row");
              const branch = rowOf(mid).querySelector(":scope > [data-sidebar-tree-branch]");
              return {
                kind: branch?.getAttribute("data-sidebar-tree-branch") ?? null,
                lineX: branch ? branch.getBoundingClientRect().left : null,
                leafBottom: rowOf(leaf).getBoundingClientRect().bottom,
                nextTop: rowOf(next).getBoundingClientRect().top,
              };
            },
            {
              mid: fixture.treeMids[open],
              leaf: fixture.treeLeaves[open],
              next: fixture.treeMids[1 - open],
            },
          );
          assert.equal(subtree.kind, "through", "the open child shown first is not the last");
          const subtreeX = Math.round(subtree.lineX);
          for (const [y, where] of [
            [Math.ceil(subtree.leafBottom) - 1, "at the bottom pixel of the open child's last row"],
            [Math.round(subtree.nextTop) - 1, "in the gap above the next child"],
          ]) {
            assert.notDeepEqual(
              await pixelAt(page, subtreeX, y),
              await pixelAt(page, subtreeX - 4, y),
              `the line has no hole ${where}`,
            );
          }
          assert.deepEqual(problems, []);
        } finally {
          await context.close();
        }
      });
    }
  }

  it("starts from the compact sidebar and the standard mention menu with first-turn tools", async () => {
    const previousThreads = await activeThreadIds();
    const cleanup = new AsyncDisposableStack();
    try {
      server.installPlugin(fileURLToPath(new URL("./mention-observer/", import.meta.url)));
      cleanup.defer(() => server.bb(["plugin", "remove", "mention-observer"]));
      const assigned = await rpc("bots.v2.create", {
        name: "Mention Specialist",
        instructions: "PRIVATE-INSTRUCTIONS-MENTION",
        newChat: { projectId: projects.alpha, firstMessage: "Editable starter" },
      });
      cleanup.defer(() => rpc("bots.v1.remove", { botId: assigned.id }));
      cleanup.defer(async () => {
        // The suite is serial. Include sends that created a thread before an assertion failed.
        for (const id of await activeThreadIds()) {
          if (!previousThreads.has(id)) server.bb(["thread", "delete", id, "--yes"]);
        }
        assert.deepEqual(await activeThreadIds(), previousThreads);
      });
      await rpc("bots.v2.update", {
        botId: assigned.id,
        expectedRevision: assigned.revision,
        memory: "PRIVATE-MEMORY-MENTION",
      });
      // The root pickers use the last app-selected execution in this project.
      await server.api("POST", "/threads", {
        projectId: projects.alpha,
        providerId: STUB_PROVIDER,
        model: STUB_MODEL,
        origin: "app",
        environment: { type: "project-default" },
        input: [{ type: "text", text: "[stub:reply seed]", mentions: [] }],
      });
      const { context, page, problems } = await openApp(browser, "light");
      cleanup.defer(() => context.close());
      const root = page.locator("#root-compose-prompt");
      const pill = root.locator('[data-prompt-mention="true"]');
      const send = async (label, selected) => {
        const before = await activeThreadIds();
        await root.press("End");
        await page.keyboard.insertText(" [stub:reply mention-e2e-" + label + "]");
        await root.press("Enter");
        const id = await waitFor("one new task", 30000, async () => {
          const added = [...(await activeThreadIds())].filter((key) => !before.has(key));
          return added.length === 1 && added[0];
        });
        await waitTurns(id, 1);
        assert.deepEqual(
          [...(await activeThreadIds())].filter((key) => !before.has(key)),
          [id],
        );
        const created = await thread(id);
        assert.equal(created.originPluginId, null);
        if (selected) assert.equal(created.projectId, projects.alpha);
        const first = await waitFor("first stub input", 30000, () =>
          stubRecords().find(
            (row) => row.kind === "prompt" && row.text.includes("mention-e2e-" + label),
          ),
        );
        assert.equal(
          stubRecords().find((row) => row.kind === "prompt" && row.sessionId === first.sessionId)
            ?.text,
          first.text,
        );
        const member = await rpc("bots.v2.forThreads", { keys: [id] });
        assert.equal(member[id]?.botId ?? null, selected ? assigned.id : null);
        const seen = await server.api("GET", "/plugins/mention-observer/http/starts");
        assert.deepEqual(
          seen.filter((row) => row.threadId === id),
          [
            {
              threadId: id,
              status: "pending",
              submission: null,
              mentions: selected ? [{ pluginId: BOTS, itemId: "coworkers:" + assigned.id }] : [],
            },
          ],
        );
        if (selected) {
          assert.equal(member[id].startedFromBot, true);
          assert.match(first.text, /PRIVATE-INSTRUCTIONS-MENTION/);
          assert.match(first.text, /PRIVATE-MEMORY-MENTION/);
          await waitFor("bot_read in this first session", 30000, () =>
            stubRecords().some(
              (row) =>
                row.kind === "tools" &&
                row.sessionId === first.sessionId &&
                row.tools?.includes("bot_read"),
            ),
          );
        } else {
          assert.doesNotMatch(first.text, /PRIVATE-(INSTRUCTIONS|MEMORY)-MENTION/);
        }
      };
      await threadLink(page, fixture.h1).click();
      await page.waitForURL(new RegExp(fixture.h1));
      const origin = page.locator("#thread-detail-follow-up-composer");
      await origin.fill("Keep my unsent draft");
      const plus = page.getByRole("link", {
        name: "New task with Mention Specialist",
        exact: true,
      });
      await page.locator(`[data-bot-id="${assigned.id}"] [data-1ma-bot-row]`).hover();
      await plus.click();
      await pill.waitFor();
      assert.match(await root.innerText(), /Editable starter/);
      assert.doesNotMatch(await root.innerText(), /Keep my unsent draft/);
      await page.goBack();
      await page.waitForURL("**/bots/" + assigned.id);
      await page
        .getByTestId("plugin-panel-body")
        .getByRole("button", { name: "New task", exact: true })
        .click();
      await pill.waitFor();
      assert.equal(await pill.count(), 1);
      await page.goBack();
      await page.waitForURL("**/bots/" + assigned.id);
      await page.goBack();
      await page.waitForURL(new RegExp(fixture.h1));
      assert.equal(await origin.innerText(), "Keep my unsent draft");
      const device = await context.newCDPSession(page);
      await device.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      await page.setViewportSize({ width: 390, height: 844 });
      assert.equal(
        await page.evaluate(() => matchMedia("(hover:none) and (pointer:coarse)").matches),
        true,
      );
      const drawer = page.locator('[data-sidebar="trigger"]:visible').first();
      if ((await drawer.getAttribute("aria-expanded")) !== "true") await drawer.click();
      await plus.click();
      await pill.waitFor();
      assert.equal(
        JSON.parse(await pill.getAttribute("data-prompt-mention-resource")).itemId,
        "coworkers:" + assigned.id,
      );
      assert.match(await root.innerText(), /Editable starter/);
      assert.doesNotMatch(await root.innerText(), /Keep my unsent draft/);
      await drawer.and(page.locator('[aria-expanded="false"]')).waitFor();
      await device.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      await device.detach();
      await page.setViewportSize({ width: 1440, height: 960 });
      await send("plus", true);
      await threadLink(page, fixture.h1).click();
      await page.waitForURL(new RegExp(fixture.h1));
      await waitFor("source draft survived", 30000, async () =>
        (await origin.innerText()).includes("Keep my unsent draft"),
      );
      await threadLink(page, fixture.plain).click();
      await page.waitForURL(new RegExp(fixture.plain));
      // This button belongs to the 1ma server package, which says task for thread.
      const newThread = page.getByRole("button", { name: /^New task(?: \([^)]+\))?$/ });
      await newThread.click();
      const pick = async () => {
        await root.click();
        await root.pressSequentially("@Mention");
        await page.getByRole("button", { name: "Mention Specialist", exact: true }).click();
        await pill.waitFor();
        assert.equal(await pill.count(), 1);
      };
      await pick();
      await send("menu", true);
      await newThread.click();
      await root.fill("Reference in plain text: @Mention Specialist ");
      await send("text", false);
      // bb keeps the field's draft in the browser; a bot left there alone would take the next task.
      const kept = () =>
        page.evaluate(
          (id) =>
            Object.entries(localStorage).some(
              ([key, value]) => key.startsWith("bb.promptbox.contents-draft") && value.includes(id),
            ),
          assigned.id,
        );
      for (const [where, leave] of [
        [
          "once a task opens",
          async () => {
            await threadLink(page, fixture.plain).click();
            await page.waitForURL(new RegExp(fixture.plain));
          },
        ],
        ["when the app opens again", () => page.reload()],
      ]) {
        await newThread.click();
        await pick();
        await waitFor("the bot in the stored draft", 30000, kept);
        await leave();
        await waitFor("no bot in the stored draft " + where, 30000, async () => !(await kept()));
        await newThread.click();
        await root.waitFor();
        assert.equal(await pill.count(), 0, "the field is empty " + where);
      }
      assert.deepEqual(problems, []);
    } finally {
      await cleanup.disposeAsync();
    }
  });

  it("orders, completes and nests conversations in the bot tree", async () => {
    const { context, page } = await openApp(browser, "light");
    try {
      await expandBot(page, "Visual Bot");
      const group = page.locator(`[data-bot-id="${fixture.visible.id}"]`);
      const row = threadLink(group, fixture.v2);
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Move to top", exact: true }).click();
      const order = () =>
        group
          .locator("a[data-sidebar-thread-id]")
          .evaluateAll((rows) => rows.map((link) => link.dataset.sidebarThreadId));
      await waitFor(
        "the menu moves the second conversation to the top",
        30 * SECOND,
        async () => (await order())[0] === fixture.v2,
      );
      await row.click({ button: "right" });
      const markDone = page.getByRole("menuitem", { name: "Mark as done", exact: true });
      await markDone.waitFor();
      await screenshot(page, "bot-conversation-menu");
      await markDone.click();
      await row.waitFor({ state: "detached" });
      await group.getByRole("button", { name: "Done: 1", exact: true }).click();
      await row.waitFor();
      assert.equal(await completedOf(fixture.visible.id, fixture.v2), true);
      await screenshot(page, "bot-conversation-done");
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Mark as not done", exact: true }).click();
      await group
        .getByRole("button", { name: "Done: 1", exact: true })
        .waitFor({ state: "detached" });
      await row.waitFor();
      assert.equal(await completedOf(fixture.visible.id, fixture.v2), false);
      const overParent = (selector) =>
        group.locator(selector).filter({ has: threadLink(page, fixture.v1) });
      const drag = async (placement, hint, shot) => {
        const from = await row.boundingBox();
        const parent = threadLink(group, fixture.v1);
        const to = await parent.boundingBox();
        assert.ok(from && to);
        const x = to.x + 36;
        const y = placement === "inside" ? to.y + to.height / 2 : to.y + to.height - 2;
        await page.mouse.move(from.x + 36, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + 46, from.y + from.height / 2 + 3, { steps: 4 });
        await page.mouse.move(x, y, { steps: 18 });
        await hint.waitFor({ timeout: 10 * SECOND });
        await screenshot(page, shot);
        await page.mouse.up();
      };
      await drag(
        "after",
        overParent('[data-sidebar-reorder-placement="after"]'),
        "bot-conversation-reorder",
      );
      await waitFor(
        "the drag changes the saved bot order",
        30 * SECOND,
        async () =>
          (await conversations(fixture.visible.id))[0].threadId === fixture.v1 &&
          (await order())[0] === fixture.v1,
      );
      await drag(
        "inside",
        overParent('[data-sidebar-nest-target="valid"]'),
        "bot-conversation-nest",
      );
      await waitFor(
        "the dragged conversation has a real parent",
        30 * SECOND,
        async () => (await thread(fixture.v2)).parentThreadId === fixture.v1,
      );
      // bb tells the new parent about its child two seconds later; until that
      // turn ends, its branch does not go to Done.
      await waitNotice(fixture.v1, "ownership-assigned", fixture.v2);
      await waitStatus(fixture.v1, "idle");
      await page.reload();
      await expandBot(page, "Visual Bot");
      await group
        .getByRole("button", { name: "Collapse Bot conversation one tasks", exact: true })
        .waitFor();
      assert.deepEqual(await order(), [fixture.v1, fixture.v2]);
      await screenshot(page, "bot-conversation-subchat");

      await threadLink(group, fixture.v1).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Mark as done", exact: true }).click();
      await row.waitFor({ state: "detached" });
      assert.deepEqual(await order(), [], "the sub-chat leaves with its parent");
      await group.getByRole("button", { name: "Done: 1", exact: true }).click();
      await row.waitFor();
      assert.deepEqual(await order(), [fixture.v1, fixture.v2]);
      await screenshot(page, "bot-conversation-branch-done");
      await row.click({ button: "right" });
      await page.getByRole("menuitem", { name: "Mark as not done", exact: true }).click();
      await group
        .getByRole("button", { name: "Done: 1", exact: true })
        .waitFor({ state: "detached" });
      await row.waitFor();
      assert.deepEqual(await order(), [fixture.v1, fixture.v2]);
      assert.equal(await completedOf(fixture.visible.id, fixture.v1), false);

      // Below an open branch the line is drawn under all of it, not under its first row.
      await drag(
        "after",
        overParent(".after\\:bg-sidebar-ring").filter({ has: threadLink(page, fixture.v2) }),
        "bot-conversation-below-branch",
      );
      await waitFor(
        "the edge of a top-level conversation takes the sub-chat out",
        30 * SECOND,
        async () => (await thread(fixture.v2)).parentThreadId === null,
      );
      await group
        .getByRole("button", { name: "Collapse Bot conversation one tasks", exact: true })
        .waitFor({ state: "detached" });
      assert.deepEqual(await order(), [fixture.v1, fixture.v2]);
      await screenshot(page, "bot-conversation-out-of-parent");
    } finally {
      await context.close();
      await rpc("bots.v1.setCompleted", { threadId: fixture.v1, completed: false });
      await server.api("PATCH", `/threads/${fixture.v2}`, { parentThreadId: null });
    }
  });

  it("leaves conversations where they are when dragged between the open list and Done, and their parents when dragged inside Done", async () => {
    const bot = await createBot("Order Bot");
    const ids = [];
    for (const name of ["one", "two", "three", "four"]) {
      const id = await startConversation(bot, `[stub:reply order-${name}]`);
      ids.push(id);
      await rename(id, `Order ${name}`);
      await waitTurns(id, 1);
      await waitStatus(id, "idle");
    }
    const members = () => conversations(bot.id);
    const [open1, open2, done1, done2] = (await members()).map((member) => member.threadId);
    const parents = () =>
      Promise.all(
        [open1, open2, done1, done2].map(async (id) => (await thread(id)).parentThreadId ?? null),
      );
    for (const threadId of [done1, done2]) {
      await rpc("bots.v1.setCompleted", { threadId, completed: true });
    }
    // Its parent is open, so Done draws it at the top level.
    await server.api("PATCH", `/threads/${done1}`, { parentThreadId: open1 });
    const before = await members();
    const { context, page } = await openApp(browser, "light");
    try {
      await expandBot(page, "Order Bot");
      const group = page.locator(`[data-bot-id="${bot.id}"]`);
      await group.getByRole("button", { name: "Done: 2", exact: true }).click();
      await threadLink(group, done2).waitFor();
      const chip = page.locator(
        "[data-sidebar-section-drag-overlay]:not([data-sidebar-touch-armed-chip])",
      );
      const drag = async (fromId, toId, offset, held) => {
        const from = await threadLink(group, fromId).boundingBox();
        const to = await threadLink(group, toId).boundingBox();
        assert.ok(from && to);
        await page.mouse.move(from.x + 36, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(from.x + 46, from.y + from.height / 2 + 3, { steps: 4 });
        await page.mouse.move(to.x + 36, to.y + offset(to.height), { steps: 18 });
        await chip.waitFor({ timeout: 10 * SECOND });
        await held();
        await page.mouse.up();
        await chip.waitFor({ state: "detached" });
      };
      const hints = group.locator(
        '[data-sidebar-reorder-placement], [data-sidebar-nest-target="valid"]',
      );
      const places = {
        top: () => 2,
        middle: (height) => height / 2,
        bottom: (height) => height - 2,
      };
      for (const [from, to, shot] of [
        [open2, done1, "bot-conversation-open-over-done"],
        [done1, open2, "bot-conversation-done-over-open"],
      ]) {
        for (const [place, offset] of Object.entries(places)) {
          await drag(from, to, offset, async () => {
            // Longer than a row needs under the pointer to become the parent.
            await page.waitForTimeout(SECOND);
            if (place === "middle") await screenshot(page, shot);
            assert.equal(await hints.count(), 0, `${shot} offers nothing at the ${place}`);
          });
        }
      }
      // The same gesture inside the open list does move, so the ones above were drags.
      await drag(open1, open2, places.bottom, () =>
        group.locator('[data-sidebar-reorder-placement="after"]').waitFor(),
      );
      await waitFor(
        "the drag inside the open list is saved",
        30 * SECOND,
        async () => (await members())[0].threadId === open2,
      );
      const [first, second, ...rest] = before;
      assert.deepEqual(await members(), [second, first, ...rest]);
      assert.deepEqual(await parents(), [null, null, open1, null]);
      await drag(done2, done1, places.top, async () => {
        await group.locator('[data-sidebar-reorder-placement="before"]').waitFor();
        await screenshot(page, "bot-conversation-order-in-done");
      });
      await waitFor(
        "the drag inside Done is saved",
        30 * SECOND,
        async () => (await members())[2].threadId === done2,
      );
      assert.deepEqual(await members(), [second, first, rest[1], rest[0]]);
      assert.deepEqual(await parents(), [null, null, open1, null]);
      assert.equal(
        await group.getByRole("button", { name: "Done: 2", exact: true }).count(),
        1,
        "both done conversations are still there",
      );
      await rpc("bots.v1.setCompleted", { threadId: done2, completed: false });
      await group.getByRole("button", { name: "Done: 1", exact: true }).waitFor();
      assert.deepEqual(await parents(), [null, null, open1, null]);
    } finally {
      await context.close();
      await server.api("PATCH", `/threads/${done1}`, { parentThreadId: null });
      await rpc("bots.v1.remove", { botId: bot.id });
      for (const id of ids) server.bb(["thread", "archive", id]);
    }
  });

  it("draws a bot's face that moves by the plugin's own styles", async () => {
    const { context, page, problems } = await openApp(browser, "light");
    try {
      const face = page.locator(`[data-bot-id="${fixture.visible.id}"] [data-1ma-coworker-face]`);
      await face.waitFor({ timeout: 30 * SECOND });
      const motion = await face.getAttribute("data-1ma-coworker-motion");
      const animation = await face
        .locator(".ma-coworker-body")
        .evaluate((element) => getComputedStyle(element).animationName);
      // The bot's look is calm; it is working while a fixture thread still runs.
      const expected = { working: "ma-coworker-bob", calm: "ma-coworker-look" }[motion];
      assert.ok(expected !== undefined, `motion ${motion}`);
      assert.equal(animation, expected, `motion ${motion}`);
      await screenshot(page, "bot-face");
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
    }
  });

  it("moves a conversation dragged from a project onto a bot's face to the top of that bot", async () => {
    const { context, page, problems } = await openApp(browser, "light");
    try {
      await waitDrawn(page, threadLink(page, fixture.plain), "plain-thread");
      await expandBot(page, "Visual Bot");
      const botScope = `[data-bot-id="${fixture.visible.id}"]`;
      const face = page.locator(`${botScope} [data-1ma-bot-avatar]`);
      const from = await threadLink(page, fixture.plain).boundingBox();
      const to = await face.boundingBox();
      assert.ok(from !== null && to !== null);
      await page.mouse.move(from.x + 40, from.y + from.height / 2);
      await page.mouse.down();
      // dnd-kit starts after a short move; then travel to the bot in steps.
      await page.mouse.move(from.x + 46, from.y + from.height / 2 + 6, { steps: 4 });
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 20 });
      await page.mouse.move(to.x + to.width / 2 + 2, to.y + to.height / 2 + 1, { steps: 2 });
      await screenshot(page, "drag-onto-bot");
      await page
        .locator(`${botScope} [data-1ma-drop-place="first"]`)
        .waitFor({ timeout: 10 * SECOND });
      await page.mouse.up();
      await page
        .locator(`${botScope} a[data-sidebar-thread-id="${fixture.plain}"]`)
        .waitFor({ timeout: 30 * SECOND });
      const ids = await page
        .locator(`${botScope} a[data-sidebar-thread-id]`)
        .evaluateAll((links) => links.map((link) => link.getAttribute("data-sidebar-thread-id")));
      assert.equal(ids[0], fixture.plain, "the dropped conversation is the bot's first");
      assert.equal(await threadLink(page, fixture.plain).count(), 1, "it left its project");
      assert.equal((await conversations(fixture.visible.id))[0].threadId, fixture.plain);
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
      await rpc("bots.v1.assign", { threadId: fixture.plain, botId: null });
    }
  });

  it("returns a hidden bot and its conversation to the open sidebar when work starts", async () => {
    const { context, page } = await openApp(browser, "light");
    const bot = page.locator(`[data-bot-id="${fixture.hidden.id}"]`);
    try {
      await waitDrawn(page, page.getByText("1 hidden", { exact: true }), "bot-waiting-for-work");
      await threadLink(page, fixture.h1).waitFor();
      assert.equal(await bot.count(), 0);
      await say(fixture.h1, "[stub:until hidden-bot-working]");
      await waitStatus(fixture.h1, "active");
      await waitDrawn(page, threadLink(bot, fixture.h1), "bot-returned-to-work");
      await page.locator("[data-1ma-hidden-bots]").waitFor({ state: "detached" });
      assert.equal(await threadLink(page, fixture.h1).count(), 1);
      assert.equal((await rpc("bots.v1.get", { botId: fixture.hidden.id })).hidden, false);
      await screenshot(page, "hidden-bot-returned-to-work");
    } finally {
      signal("hidden-bot-working");
      await context.close();
    }
  });

  it("shows a bot's running workflow under its thread and opens the agent at work", async () => {
    server.bb(["plugin", "enable", "workflows"]);
    const bot = await createBot("Runner", { role: "Orchestrator" });
    const origin = await startConversation(bot, "[stub:reply ready]", projects.alpha);
    await waitTurns(origin, 1);
    await waitStatus(origin, "idle");
    await rename(origin, "Workflow origin");
    const runs = async () =>
      (await server.rpc("workflows", "workflowActiveRuns", { threadId: origin })).runs;
    await waitFor("the Workflows plugin answers", 60 * SECOND, () =>
      runs().then(
        () => true,
        () => false,
      ),
    );
    const script = [
      'export const meta = { name: "e2e-review", description: "One agent at work", phases: [{ title: "Look" }] };',
      'phase("Look");',
      // Split so the stub does not hold the origin's own turn on this marker:
      // it looks for markers anywhere in a prompt. The worker gets it whole.
      'return await agent("[stub:" + "until workflow-agent] look around", { label: "Looker" });',
    ].join("\n");
    let context;
    try {
      await say(origin, stubCall("bb_workflow_run", { script }));
      let workerId = null;
      await waitFor("the workflow agent at work", 120 * SECOND, async () => {
        const calls = (await runs()).flatMap((run) => run.phases.flatMap((phase) => phase.calls));
        workerId = calls.find((call) => call.status === "running")?.childThreadId ?? null;
        return workerId !== null;
      }).catch((error) => {
        throw new Error(`${error.message}\n${diagnose()}`, { cause: error });
      });
      const app = await openApp(browser, "light");
      context = app.context;
      const { page, problems } = app;
      await expandBot(page, "Runner");
      const run = page.getByRole("button", { name: "e2e-review, 1 running", exact: true });
      await waitDrawn(page, run, "workflow-run");
      await run.click();
      await screenshot(page, "workflow-run-agents");
      await page.getByRole("button", { name: "Looker", exact: true }).click();
      await page.waitForURL((url) => url.href.includes(workerId), { timeout: 30 * SECOND });
      assert.deepEqual(problems, []);
    } finally {
      signal("workflow-agent");
      await context?.close();
    }
  });

  it("keeps a fork with its bot, previews its instructions and returns it to the project on No bot", async () => {
    const bot = await createBot("Editor", {
      role: "Copy editor",
      instructions: "Use short sentences.",
    });
    const source = await startConversation(bot, "[stub:reply source]", projects.beta, {
      providerId: "acp-omp",
    });
    await waitTurns(source, 1);
    await waitStatus(source, "idle");
    await rename(source, "Original draft");
    await rpc("bots.v1.setCompleted", { threadId: source, completed: true });
    const fork = await server.api("POST", "/threads/fork", {
      sourceThreadId: source,
      title: "Revised draft",
      input: [{ type: "text", text: "[stub:reply revised]", mentions: [] }],
    });
    await waitStatus(fork.id, "idle");
    const first = stubRecords().find(
      (entry) => entry.kind === "prompt" && entry.text.includes("[stub:reply revised]"),
    );
    assert.ok(first, "the agent received the fork's first message");
    const forkSession = stubRecords().find(
      (entry) => entry.kind === "fork" && entry.sessionId === first.sessionId,
    );
    assert.ok(forkSession, "the first message reached the session returned by session/fork");
    assert.notEqual(forkSession.sessionId, forkSession.sourceSessionId);
    assert.ok(
      stubRecords().some(
        (entry) =>
          entry.kind === "prompt" &&
          entry.sessionId === forkSession.sourceSessionId &&
          entry.text.includes("[stub:reply source]"),
      ),
      "the fork cloned the original conversation",
    );
    await waitFor("bot_read in the fork's first session", 60 * SECOND, async () =>
      stubRecords().some(
        (entry) =>
          entry.kind === "tools" &&
          entry.sessionId === forkSession.sessionId &&
          entry.tools?.includes("bot_read"),
      ),
    );
    const { context, page } = await openApp(browser, "light");
    try {
      const group = page.locator(`[data-bot-id="${bot.id}"]`);
      await waitDrawn(page, threadLink(group, fork.id), "continued-bot-conversation");
      assert.deepEqual(
        await group
          .locator("a[data-sidebar-thread-id]")
          .evaluateAll((rows) => rows.map((row) => row.dataset.sidebarThreadId)),
        [fork.id, source],
      );
      await threadLink(group, fork.id).click();
      await page.waitForURL((url) => url.href.includes(fork.id));
      await waitDrawn(page, page.getByText("revised", { exact: true }), "fork-reply");
      const info = page.getByTestId("thread-info-tab").getByRole("button");
      const preview = page.getByRole("button", { name: "View bot instructions" });
      const openPanel = page.getByRole("button", { name: "Show right panel" });
      const panelReady = info.or(preview).first();
      await waitDrawn(page, openPanel.or(panelReady).first(), "fork-panel-controls");
      if (await openPanel.isVisible()) await openPanel.click();
      await waitDrawn(page, panelReady, "fork-info-or-preview");
      if (!(await preview.isVisible())) await info.click();
      await waitDrawn(page, preview, "fork-instructions");
      await preview.click();
      const dialog = page.getByRole("dialog", { name: "Instructions from Editor" });
      await dialog.getByText("Use short sentences.", { exact: false }).waitFor();
      await page.screenshot({
        path: `${screenshotDir}/continuation-bot-instructions.png`,
        animations: "disabled",
      });
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Editor", exact: true }).click();
      await page.getByRole("menuitem", { name: "No bot" }).click();
      await threadLink(group, fork.id).waitFor({ state: "detached" });
      await threadLink(page, fork.id).waitFor();
      assert.equal(
        (await groupsOf(page, ["Bots", "Alpha", "Beta"], [fork.id])).groupOf[fork.id],
        "Beta",
      );
      assert.equal(await rpc("bots.v1.forThread", { threadId: fork.id }), null);
    } finally {
      await context.close();
      await rpc("bots.v1.remove", { botId: bot.id });
    }
  });

  it("creates a section, moves bots dragged onto it or next to another one, and folds it", async () => {
    const side = await createBot("Side Bot", { role: "Neighbour" });
    const { context, page, problems } = await openApp(browser, "light");
    let sectionId = null;
    const rowOf = (botId) => page.locator(`[data-bot-id="${botId}"] [data-1ma-bot-row]`);
    // dnd-kit starts after a short move; then travel to the target in steps.
    const drag = async (row, x, y) => {
      const from = await row.boundingBox();
      assert.ok(from !== null);
      await page.mouse.move(from.x + 60, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(from.x + 66, from.y + from.height / 2 + 10, { steps: 4 });
      await page
        .locator('[data-1ma-bot-row][aria-pressed="true"]')
        .waitFor({ timeout: 5 * SECOND });
      await page.mouse.move(x, y, { steps: 20 });
      await page.mouse.move(x + 2, y + 1, { steps: 2 });
    };
    // Bots can be dragged again once the list has read the last move.
    const settled = () =>
      waitFor(
        "the last move is read",
        10 * SECOND,
        async () =>
          (await page
            .locator('[aria-roledescription="sortable"][aria-disabled="true"]')
            .count()) === 0,
        200,
      );
    // Only the two bots this test moves: an earlier test may have shown
    // the hidden one again.
    const listed = async () => {
      const { bots, sections } = await rpc("bots.v2.list", {});
      return {
        sections,
        bots: bots
          .filter((bot) => bot.id === side.id || bot.id === fixture.visible.id)
          .map(({ id, sectionId: inSection }) => [id, inSection]),
      };
    };
    try {
      const visual = fixture.visible.id;
      await waitDrawn(page, rowOf(side.id), "side-bot");
      await expandBot(page, "Visual Bot");
      await threadLink(page, fixture.v1).waitFor({ timeout: 30 * SECOND });

      await page.getByText("Bots", { exact: true }).first().hover();
      await page.getByRole("button", { name: "New bot or section", exact: true }).click();
      await page.getByRole("menuitem", { name: "New section" }).click();
      await page.getByRole("textbox", { name: "Section name" }).fill("Research");
      await page.getByRole("button", { name: "Create section" }).click();
      // The dialog covers the page until it closes.
      await page.getByRole("dialog").waitFor({ state: "detached", timeout: 30 * SECOND });
      const section = page.locator("[data-1ma-coworker-section]", { hasText: "Research" });
      await section.waitFor({ timeout: 30 * SECOND });
      sectionId = await section.getAttribute("data-1ma-coworker-section");
      const inSection = (botId) =>
        page.locator(`[data-1ma-coworker-section="${sectionId}"] [data-bot-id="${botId}"]`);

      // Onto a section's header: to the end of the section.
      const header = await section.boundingBox();
      await drag(rowOf(visual), header.x + 60, header.y + 12);
      await screenshot(page, "drag-bot-into-section");
      await page.mouse.up();
      await inSection(visual).waitFor({ timeout: 30 * SECOND });
      assert.deepEqual(await listed(), {
        sections: [{ id: sectionId, name: "Research" }],
        bots: [
          [side.id, null],
          [visual, sectionId],
        ],
      });
      await settled();

      // An expanded bot onto the top half of another one's row: before
      // it, though the dragged block with its threads reaches below that row.
      const target = await rowOf(side.id).boundingBox();
      await drag(rowOf(visual), target.x + 60, target.y + target.height / 4);
      await page.mouse.up();
      await inSection(visual).waitFor({ state: "detached", timeout: 30 * SECOND });
      await waitFor("the bot is saved before the other", 10 * SECOND, async () => {
        const { bots } = await listed();
        return (
          JSON.stringify(bots) ===
          JSON.stringify([
            [visual, null],
            [side.id, null],
          ])
        );
      });
      await settled();

      const sectionBox = await section.boundingBox();
      await drag(rowOf(side.id), sectionBox.x + 60, sectionBox.y + 12);
      await page.mouse.up();
      await inSection(side.id).waitFor({ timeout: 30 * SECOND });
      await settled();
      // The sidebar swallows a click within 350 ms of a drop: the click that
      // ends a drag must not open what it was dropped on.
      await page.waitForTimeout(500);

      await page.getByRole("button", { name: "Collapse Research section", exact: true }).click();
      await inSection(side.id).waitFor({ state: "detached", timeout: 10 * SECOND });
      await screenshot(page, "bot-section-folded");
      await waitFor(
        "the folded section is remembered",
        10 * SECOND,
        () => foldedBots().includes(`section:${sectionId}`),
        2 * SECOND,
      );
      assert.deepEqual(problems, []);
    } finally {
      await context.close();
      if (sectionId !== null) await rpc("bots.v2.removeSection", { sectionId });
      await rpc("bots.v1.remove", { botId: side.id });
    }
  });

  // A task with open subtasks stays pinned while they scroll under it. The
  // bot's own row scrolls away, so its tasks take the place right under the
  // block's header, as a project's tasks do under the project's.
  it("pins a bot's tasks where a project's are pinned, on a desktop and a phone", async () => {
    const bot = await createBot("Pinned Bot", { role: "Scrolls away" });
    const root = await startConversation(bot, "[stub:reply root]", projects.alpha);
    await rename(root, "Bot tree root");
    const under = (title, parent) =>
      regularThread(projects.alpha, title, "[stub:reply under]", ["--parent-thread", parent]);
    const mid = under("Bot tree mid", root);
    const leaf = under("Bot tree leaf", mid);
    await Promise.all([root, mid, leaf].map((id) => waitTurns(id, 1)));
    const trees = {
      project: [fixture.treeRoot, fixture.treeMids[0], fixture.treeLeaves[0]],
      bot: [root, mid, leaf],
    };
    try {
      for (const device of Object.keys(DEVICES)) {
        const { viewport } = DEVICES[device];
        const context = await browser.newContext({
          ...DEVICES[device],
          viewport: { ...viewport, height: 400 },
          colorScheme: "light",
        });
        const page = await context.newPage();
        const problems = [];
        page.on("pageerror", (error) => problems.push(error.message));
        const pinned = {};
        try {
          for (const [name, ids] of Object.entries(trees)) {
            await page.goto(`${server.url}/projects/${projects.alpha}/threads/${ids[2]}`);
            await page
              .getByRole("button", { name: "Skip setup" })
              .click({ timeout: (name === "project" ? 20 : 1) * SECOND })
              .catch(() => {});
            if (device === "phone") {
              await page
                .getByRole("button", { name: /^toggle sidebar/i })
                .first()
                .click();
            }
            await expandBot(page, "Pinned Bot");
            await waitDrawn(page, threadLink(page, ids[2]), `pinned-${name}-${device}`);
            await page.mouse.move(0, 0);
            // Half of the leaf goes under the pinned task above it. The sidebar
            // draws rows as they come near, so the place is found in steps.
            pinned[name] = await page.evaluate(async (tree) => {
              const link = (id) => document.querySelector(`a[data-sidebar-thread-id="${id}"]`);
              const tier = (id) => link(id).closest('[data-sidebar-sticky-tier="parent"]');
              const row = (id) => link(id).closest("[data-sidebar-rename-row]");
              const [root, mid, leaf] = tree;
              const labelOf = '[data-sidebar-sticky-tier="label"]';
              let section = tier(root).parentElement;
              while (section.querySelector(labelOf) === null) section = section.parentElement;
              let scroller = section;
              while (
                scroller.scrollHeight <= scroller.clientHeight ||
                !/auto|scroll/.test(getComputedStyle(scroller).overflowY)
              ) {
                scroller = scroller.parentElement;
              }
              const box = (element) => element.getBoundingClientRect();
              const offPlace = () => {
                const midBottom =
                  box(scroller).top +
                  Number.parseFloat(getComputedStyle(tier(mid)).top) +
                  box(tier(mid)).height;
                return box(row(leaf)).top + box(row(leaf)).height / 2 - midBottom;
              };
              for (let step = 0; step < 20 && Math.abs(offPlace()) >= 1; step += 1) {
                scroller.scrollBy({ top: offPlace(), behavior: "instant" });
                await new Promise((resolve) => {
                  requestAnimationFrame(() => requestAnimationFrame(resolve));
                });
              }
              const gap = (upper, lower) => Math.round(box(lower).top - box(upper).bottom);
              return {
                rootUnderHeader: gap(section.querySelector(labelOf), tier(root)),
                midUnderRoot: gap(tier(root), tier(mid)),
                leafOffPlace: Math.round(offPlace()),
              };
            }, ids);
            await screenshot(page, `pinned-${name}-${device}`);
          }
          assert.equal(pinned.project.leafOffPlace, 0, "the leaf scrolls under its parent");
          assert.deepEqual(pinned.bot, pinned.project, `the same places on a ${device}`);
          assert.deepEqual(problems, []);
        } finally {
          await context.close();
        }
      }
    } finally {
      server.bb(["thread", "archive", root]);
      await rpc("bots.v1.remove", { botId: bot.id });
    }
  });

  it("draws no block and keeps every conversation in its project when 1ma-bots is disabled", async () => {
    server.bb(["plugin", "disable", BOTS]);
    const { context, page } = await openApp(browser, "light");
    try {
      await waitDrawn(page, threadLink(page, fixture.plain), "plain-thread");
      // A project lists its first five threads; the ones the block hands back
      // can sit under "Show N more", which the sidebar may fold again while it
      // settles, so it is opened until they show. The sidebar draws only the
      // rows near the screen, and the rows compared here span Alpha's open list
      // and Beta, so the window is made tall enough to hold the whole list.
      await page.setViewportSize({ width: VIEWPORT.width, height: 2400 });
      const handedBack = [fixture.v1, fixture.v2, fixture.h1];
      await waitFor("the conversations the block hands back", 30 * SECOND, async () => {
        for (const label of await page.locator("[data-sidebar-show-more-label]").all()) {
          if (/^Show \d+ more$/.test((await label.textContent()) ?? "")) await label.click();
        }
        const shown = await Promise.all(handedBack.map((id) => threadLink(page, id).isVisible()));
        return shown.every(Boolean);
      }).catch(async (error) => {
        await screenshot(page, "failed-sidebar-bots-disabled");
        const rows = await Promise.all(
          handedBack.map(async (id) => {
            const link = threadLink(page, id);
            const count = await link.count();
            const box = count > 0 ? await link.first().boundingBox() : null;
            return { id, count, visible: await link.isVisible(), box };
          }),
        );
        const sidebar = await page
          .locator("[data-sidebar-thread-id]")
          .evaluateAll((links) =>
            links.map(
              (link) => `${link.getAttribute("data-sidebar-thread-id")} ${link.textContent}`,
            ),
          );
        throw new Error(`${error.message}\n${JSON.stringify(rows)}\n${sidebar.join("\n")}`, {
          cause: error,
        });
      });
      const layout = await groupsOf(
        page,
        ["Alpha", "Beta"],
        [fixture.v1, fixture.v2, fixture.plain, fixture.h1],
      );
      assert.deepEqual(layout.groupOf, {
        [fixture.v1]: "Alpha",
        [fixture.v2]: "Alpha",
        [fixture.plain]: "Alpha",
        [fixture.h1]: "Beta",
      });
      await screenshot(page, "sidebar-bots-disabled");
      assert.equal(await page.locator('[data-sidebar-section-id="1ma-bots"]').count(), 0);
      assert.equal(await page.locator("[data-bot-id]").count(), 0);
    } finally {
      await context.close();
      server.bb(["plugin", "enable", BOTS]);
    }
  });
});

// The 1ma theme's type and text colors, measured on rendered elements of the
// built server on a desktop and a phone, so a bb release that moves what the
// theme styles fails here. The type scale, corners and shadows live in bb's
// base and hold under bb's own palette too. Screenshots before (bb's palette)
// and after.
describe("1ma theme typography", () => {
  // Text keeps bb's sizes and weights under every palette: the 1ma palette
  // changes text colours only. bb's body text is 13px on desktops and 15px
  // on phones.
  const BB_BODY = { desktop: 13, phone: 15 };
  // bb's small step (`text-xs`): the project header and "Show N more".
  const BB_SMALL = { desktop: 12, phone: 14 };
  // What bb's palette drew, by device and theme, for the 1ma palette to match.
  const bbType = {};
  const typeOf = (seen, chrome) => ({
    body: px(seen.body),
    heading: px(seen.heading.size),
    headingWeight: seen.heading.weight,
    inlineCode: px(seen.inlineCode),
    codeBlock: px(seen.codeBlock),
    composer: px(seen.composer),
    sidebarRow: chrome.sidebarRow,
    projectHeader: chrome.projectHeader,
    menuItem: chrome.menuItem,
    dialogTitle: chrome.dialogTitle,
    settingsTitle: chrome.settingsTitle,
    settingsLabel: chrome.settingsLabel,
  });
  // Corners and shadows by role, t3's: menu items 4; task rows, tooltips
  // and a question's tabs and options 6; controls, menus, popovers and code
  // blocks 8; settings groups 12; dialogs, the composer, the user's bubble and
  // the cards stacked on the composer 16 (a dialog on a phone is a drawer,
  // rounded at the top); buttons that send to the agent round.
  const SHAPE = {
    button: "8px",
    control: "8px",
    menu: "8px",
    menuItem: "4px",
    badge: "4px",
    row: "6px",
    tooltip: "6px",
    option: "6px",
    tab: "6px",
    codeFrame: "8px",
    settingsGroup: "12px",
    dialog: "16px",
    composer: "16px",
    banner: "16px",
  };
  // The person's message, as in t3: a filled bubble without a border, 12px
  // inside, at most 80% of the column on a computer and on a phone.
  const BUBBLE = { radius: "16px", border: "0px", inset: "12px", filled: true, widest: "80%" };
  // Send and stop are round (D4): every corner reaches half the height.
  const ROUND = ["round", "round", "round", "round"];
  // A 28px field with small text takes the compact step; on a phone the
  // shared input grows it to 40px, and it takes a field's step with it.
  const COMPACT_FIELD = {
    desktop: { height: "28px", radius: "6px" },
    phone: { height: "40px", radius: "8px" },
  };
  const SHADOW = {
    light: {
      lift: "0 1px 2px rgb(0 0 0 / 5%)",
      menu: "0 16px 40px -18px rgb(0 0 0 / 55%)",
      dialog: "0 24px 64px -24px rgb(0 0 0 / 65%)",
      banner: "0 1px 2px rgb(0 0 0 / 5%)",
    },
    dark: {
      lift: "inset 0 1px rgb(255 255 255 / 3%)",
      menu: "0 18px 44px -18px rgb(0 0 0 / 80%)",
      dialog: "inset 0 1px rgb(255 255 255 / 4%), 0 24px 72px -20px rgb(0 0 0 / 90%)",
      banner: "0 14px 32px -18px rgb(0 0 0 / 75%)",
    },
  };
  // Controls, as t3's Button: an outline one has the xs drop shadow and none
  // while pressed; a filled one a drop shadow in its own colour at 24% under a
  // white 16% top highlight, and only a black 8% inner line while pressed.
  const CONTROL = {
    outline: ["0 1px 2px 0 rgb(0 0 0 / 5%)"],
    outlinePressed: [],
    fill: [
      "inset 0 1px rgb(255 255 255 / 16%)",
      "0 1px 2px 0 color-mix(in oklab, var(--destructive) 24%, transparent)",
    ],
    fillPressed: ["inset 0 1px rgb(0 0 0 / 8%)"],
    disabled: [],
    // t3's inner line of outline controls: on buttons and triggers a
    // ::before shadow, black 4% below in light, white 6% above in dark, and
    // a pressed button keeps a white 2% line in dark; fields, which cannot
    // carry ::before, take the same line as an inset shadow.
    line: {
      light: { rest: ["0 1px rgb(0 0 0 / 4%)"], pressed: [] },
      dark: {
        rest: ["0 -1px rgb(255 255 255 / 6%)"],
        pressed: ["0 -1px rgb(255 255 255 / 2%)"],
      },
    },
    fieldLine: { light: "inset 0 -1px rgb(0 0 0 / 4%)", dark: "inset 0 1px rgb(255 255 255 / 6%)" },
  };
  const QUEUED = "[stub:reply queued typography]";
  const TEXT = { light: "oklch(0.21 0.006 285.885)", dark: "oklch(0.97 0 0)" };
  const INK = { light: "oklch(0.3211 0 0)", dark: "oklch(0.81 0 0)" };
  const THREAD_TITLE = "Typography sample";
  // Status glyph colors, quiet beside the text: working blue, waiting for
  // an answer amber, finished and unread a green dot.
  const STATUS = {
    light: {
      working: "oklch(0.56 0.16 258)",
      input: "oklch(0.64 0.12 62)",
      done: "oklch(0.63 0.12 155)",
    },
    dark: {
      working: "oklch(0.72 0.11 252)",
      input: "oklch(0.78 0.11 70)",
      done: "oklch(0.75 0.12 155)",
    },
  };
  const assertOneMaPalette = (appearance) => {
    assert.equal(appearance.themeId, PALETTE, "a server where nobody chose a palette uses 1ma's");
    assert.match(appearance.customCss ?? "", /--1ma-text/);
  };
  let browser;
  let sample;
  let approvalThread;
  let questionThread;
  let pluginBot;
  const statusThreads = {};

  before(async () => {
    statusThreads.working = regularThread(
      projects.alpha,
      "Status working",
      "[stub:until typography-done] [stub:reply working]",
    );
    statusThreads.done = regularThread(projects.alpha, "Status done", "[stub:reply done]");
    await waitStatus(statusThreads.working, "active");
    await waitTurns(statusThreads.done, 1);
    sample = regularThread(
      projects.alpha,
      THREAD_TITLE,
      `Why does the widget stop answering at night? [stub:steps pnpm build;!pnpm test;pnpm lint] [stub:reply ${SAMPLE_ANSWER}]`,
    );
    await waitTurns(sample, 1);
    approvalThread = regularThread(projects.alpha, "Approval card", "[stub:ask Run the build]", [
      "--permission-mode",
      "accept-edits",
    ]);
    await waitFor("the approval card", 60_000, async () => {
      const cards = await server.api("GET", `/threads/${approvalThread}/interactions`);
      return cards.some((card) => card.status === "pending");
    });
    questionThread = regularThread(
      projects.alpha,
      "Question card",
      "[stub:question When should the bot answer?]",
    );
    await waitFor("the question card", 60_000, async () => {
      const cards = await server.api("GET", `/threads/${questionThread}/interactions`);
      return cards.some((card) => card.status === "pending");
    });
    statusThreads.input = questionThread;
    pluginBot = await createBot("Typography Bot", { role: "Sample" });
    await server.api("POST", `/threads/${statusThreads.working}/queued-messages`, {
      input: [{ type: "text", text: QUEUED, mentions: [] }],
    });
    browser = await launch();
  });

  after(async () => {
    try {
      const pending = async (threadId) =>
        threadId
          ? (await server.api("GET", `/threads/${threadId}/interactions`)).filter(
              (card) => card.status === "pending",
            )
          : [];
      for (const card of await pending(approvalThread)) {
        await server.api("POST", `/threads/${approvalThread}/interactions/${card.id}/resolve`, {
          decision: "allow_once",
          grantedPermissions: null,
        });
      }
      for (const card of await pending(questionThread)) {
        await server.api("POST", `/threads/${questionThread}/interactions/${card.id}/resolve`, {
          kind: "user_answer",
          answers: Object.fromEntries(
            card.payload.questions.map((question) => [
              question.id,
              { selected: [question.options[0].value] },
            ]),
          ),
        });
      }
      if (pluginBot) await rpc("bots.v1.remove", { botId: pluginBot.id });
    } finally {
      signal("typography-done");
      await browser?.close();
      usePalette(BB_PALETTE);
    }
  });

  // Runs before any test here chooses a palette.
  it("serves the 1ma palette on an updated server where nobody chose one", async () => {
    assertOneMaPalette((await server.api("GET", "/system/config")).appearance);
  });

  it("serves the 1ma palette on a new server", async () => {
    assertOneMaPalette(await newServerAppearance());
  });

  for (const [palette, tag] of [
    [BB_PALETTE, "before"],
    [PALETTE, "after"],
  ]) {
    for (const device of Object.keys(DEVICES)) {
      for (const theme of ["light", "dark"]) {
        it(`${tag === "before" ? "keeps bb's type, corners and shadows under bb's palette" : "keeps bb's type under the 1ma palette"} on a ${device} in the ${theme} theme`, async () => {
          usePalette(palette);
          const { appearance } = await server.api("GET", "/system/config");
          assert.equal(appearance.themeId, palette);
          const { context, page, problems } = await openThread(browser, {
            device,
            theme,
            threadId: sample,
          });
          const name = `${tag}-${device}-${theme}`;
          try {
            await waitPalette(page, palette);
            await shoot(page, name);
            const seen = await measure(page);
            assert.equal(seen.phoneScale, device === "phone", "the phone type scale applies");
            const [lift, menuShadow] = await shadowsOf(page, [
              SHADOW[theme].lift,
              SHADOW[theme].menu,
            ]);
            assert.deepEqual(
              {
                body: px(seen.body),
                composerRadius: seen.composerSurface.radius,
                composerLift: seen.composerSurface.shadow.endsWith(lift),
              },
              {
                body: BB_BODY[device],
                composerRadius: SHAPE.composer,
                composerLift: true,
              },
              `bb's type scale and bb's base carry the composer's shape (${seen.composerSurface.shadow})`,
            );
            const stockPlugin = await page.addStyleTag({ content: STOCK_PLUGIN_THEME });
            assert.equal(
              px((await measure(page)).body),
              BB_BODY[device],
              "a plugin built against stock bb does not change the body text's size",
            );
            await stockPlugin.evaluate((node) => node.remove());
            const finishedStep = { icon: "grey", verb: "grey", command: "text at 0.7" };
            assert.deepEqual(
              await measureSteps(page, name),
              {
                done: finishedStep,
                failed: finishedStep,
                failedStatus: "grey",
                groupErrors: "grey",
              },
              "finished steps are readable and a failed one is as grey as the others",
            );
            const composer = await measureComposer(page, {
              device,
              name,
              threadId: sample,
              // Opening a task reads it; the approval one is opened anyway.
              splitThreadId: approvalThread,
            });
            const layers = async (values) =>
              layersOf((await shadowsOf(page, [values.join(", ") || "none"]))[0]);
            const wantShadow = {
              dialog: await layers([SHADOW[theme].dialog]),
              banner: await layers([SHADOW[theme].banner]),
              menu: await layers([SHADOW[theme].menu]),
              outline: await layers(CONTROL.outline),
              outlinePressed: await layers(CONTROL.outlinePressed),
              line: await layers(CONTROL.line[theme].rest),
              linePressed: await layers(CONTROL.line[theme].pressed),
              field: await layers([...CONTROL.outline, CONTROL.fieldLine[theme]]),
              fill: await layers(CONTROL.fill),
              fillPressed: await layers(CONTROL.fillPressed),
              disabled: await layers(CONTROL.disabled),
            };
            const surface = (shape) =>
              shape === null ? null : { radius: shape.radius, shadow: layersOf(shape.shadow) };
            // Phones show menus and popovers in a drawer and no tooltips, so
            // the popups, the pane menu and the tooltip are measured on
            // desktops.
            const assertShapes = async ({ menu, shapes }) => {
              const banners = await measureBanners(page, {
                name,
                approvalThread,
                workingThread: statusThreads.working,
                queued: QUEUED,
                questionThread,
              });
              const pluginDialog = await measurePluginDialog(page, { name, botId: pluginBot.id });
              const compactChip = await measureCompactChip(page, {
                device,
                name,
                threadId: sample,
              });
              const send = await measureSend(page, {
                device,
                name,
                threadId: sample,
                workingThreadId: statusThreads.working,
              });
              const desktop = device === "desktop";
              const roleShapes = {
                codeFrame: seen.codeFrame.radius,
                userBubble: seen.userBubble,
                row: shapes.row,
                botRow: shapes.botRow,
                menuRadius: menu?.radius ?? null,
                menuShadow: menu === null ? null : menu.shadow.endsWith(menuShadow),
                menuItem: shapes.menuItem,
                tooltip: shapes.tooltip,
                dialog: { radius: shapes.dialog.radius, shadow: layersOf(shapes.dialog.shadow) },
                outline: {
                  radius: shapes.outlineButton.radius,
                  shadow: layersOf(shapes.outlineButton.shadow),
                  pressed: layersOf(shapes.outlinePressed),
                  line: layersOf(shapes.outlineLine.rest),
                  linePressed: layersOf(shapes.outlineLine.pressed),
                  disabled: layersOf(shapes.outlineDisabled.shadow),
                  lineDisabled: layersOf(shapes.outlineDisabled.line),
                },
                fill: {
                  radius: shapes.fillButton.radius,
                  shadow: layersOf(shapes.fillButton.shadow),
                  pressed: layersOf(shapes.fillPressed),
                },
                disabledButton: layersOf(banners.question.disabledButton),
                settingsGroup: shapes.settingsGroup,
                input: surface(shapes.input),
                selectTrigger: {
                  ...surface(shapes.selectTrigger),
                  line: layersOf(shapes.selectTrigger.line),
                },
                badge: surface(shapes.badge),
                compactField: shapes.compactField,
                approvalCard: surface(banners.approvalCard),
                queuedList: surface(banners.queuedList),
                questionCard: surface(banners.question.card),
                questionTab: banners.question.tab,
                questionSubmit: banners.question.submit,
                questionBack: banners.question.back,
                questionOption: banners.question.option,
                questionFreeText: surface(banners.question.freeText),
                questionHeader: {
                  oneLine: banners.question.header.oneLine.gaps,
                  wrapped: banners.question.header.wrapped.gaps,
                  wraps: banners.question.header.wrapped.lines > 1,
                },
                quietText: { hint: composer.hint, help: shapes.help },
                suggestions: surface(composer.suggestions),
                popover: surface(composer.popover),
                paneMenu: surface(composer.paneMenu),
                moveTile: composer.moveTile,
                modelTone: composer.modelTone,
                pluginDialog: surface(pluginDialog.dialog),
                botSelect: surface(pluginDialog.select),
                compactChip,
                send: {
                  ...send,
                  menu: desktop
                    ? {
                        opens: send.menu.mouse.length > 0,
                        sameByKeyboard: send.menu.keyboard.join("|") === send.menu.mouse.join("|"),
                        saveDraft: send.menu.mouse.some((item) => item.startsWith("Save draft")),
                      }
                    : send.menu,
                },
              };
              const roleWant = {
                codeFrame: SHAPE.codeFrame,
                userBubble: BUBBLE,
                row: { link: SHAPE.row, row: SHAPE.row },
                botRow: SHAPE.row,
                menuRadius: desktop ? SHAPE.menu : null,
                menuShadow: desktop ? true : null,
                menuItem: SHAPE.menuItem,
                tooltip: desktop ? SHAPE.tooltip : null,
                dialog: { radius: SHAPE.dialog, shadow: wantShadow.dialog },
                outline: {
                  radius: SHAPE.button,
                  shadow: wantShadow.outline,
                  pressed: wantShadow.outlinePressed,
                  line: wantShadow.line,
                  linePressed: wantShadow.linePressed,
                  disabled: wantShadow.disabled,
                  lineDisabled: wantShadow.disabled,
                },
                fill: {
                  radius: SHAPE.button,
                  shadow: wantShadow.fill,
                  pressed: wantShadow.fillPressed,
                },
                disabledButton: wantShadow.disabled,
                settingsGroup: SHAPE.settingsGroup,
                input: { radius: SHAPE.control, shadow: wantShadow.field },
                selectTrigger: {
                  radius: SHAPE.control,
                  shadow: wantShadow.outline,
                  line: wantShadow.line,
                },
                badge: { radius: SHAPE.badge, shadow: [] },
                compactField: COMPACT_FIELD[device],
                approvalCard: { radius: SHAPE.banner, shadow: wantShadow.banner },
                queuedList: { radius: SHAPE.banner, shadow: wantShadow.banner },
                questionCard: { radius: SHAPE.banner, shadow: wantShadow.banner },
                questionTab: SHAPE.tab,
                questionSubmit: "round",
                questionBack: "round",
                questionOption: SHAPE.option,
                questionFreeText: { radius: SHAPE.control, shadow: wantShadow.field },
                questionHeader: { oneLine: [12, 12], wrapped: [12, 12], wraps: true },
                quietText: { hint: "whole", help: "whole" },
                suggestions: { radius: SHAPE.menu, shadow: wantShadow.menu },
                popover: desktop ? { radius: SHAPE.menu, shadow: wantShadow.menu } : null,
                paneMenu: desktop ? { radius: SHAPE.menu, shadow: wantShadow.menu } : null,
                moveTile: desktop ? SHAPE.menuItem : null,
                modelTone: desktop
                  ? { rest: "muted", hover: "foreground", open: "foreground" }
                  : null,
                pluginDialog: { radius: SHAPE.dialog, shadow: wantShadow.dialog },
                botSelect: { radius: SHAPE.control, shadow: wantShadow.field },
                compactChip: SHAPE.button,
                send: desktop
                  ? {
                      empty: { width: 32, height: 32, corners: ROUND },
                      withText: {
                        group: { width: 56, height: 32, corners: ROUND },
                        submit: ["round", "0px", "0px", "round"],
                        options: ["0px", "round", "round", "0px"],
                      },
                      menu: { opens: true, sameByKeyboard: true, saveDraft: true },
                      stop: { width: 32, height: 32, corners: ROUND },
                    }
                  : {
                      empty: { width: 40, height: 40, corners: ROUND },
                      withText: { submit: { width: 40, height: 40, corners: ROUND }, options: 0 },
                      menu: { longPress: true, kept: "Round" },
                      stop: { width: 40, height: 40, corners: ROUND },
                    },
              };
              assert.deepEqual(
                roleShapes,
                roleWant,
                `every surface takes its role's corner and shadow\nactual ${JSON.stringify(roleShapes)}\nwanted ${JSON.stringify(roleWant)}\nsend menu ${JSON.stringify(send.menu)}`,
              );
            };

            const assertStatus = async (status) => {
              const [working, input, done] = await colorsOf(page, [
                STATUS[theme].working,
                STATUS[theme].input,
                STATUS[theme].done,
              ]);
              assert.deepEqual(
                status,
                { working, input, done: { color: done, width: "6px", height: "6px" } },
                "task states take bb's status tokens under every palette",
              );
            };

            if (tag === "before") {
              const chrome = await measureChrome(page, {
                device,
                name,
                threadId: sample,
                threadTitle: THREAD_TITLE,
                statusThreads,
              });
              bbType[`${device}-${theme}`] = typeOf(seen, chrome);
              assert.equal(
                chrome.projectHeader,
                BB_SMALL[device],
                "the project header, and Show N more with it, is on bb's small step",
              );
              await assertShapes(chrome);
              await assertStatus(chrome.status);
              assert.deepEqual(problems, []);
              return;
            }

            assert.ok(seen.interLoaded, "Inter is loaded");
            assert.match(seen.proseFont, /^"Inter Variable"/);
            const [text, ink, answer] = await colorsOf(page, [
              TEXT[theme],
              INK[theme],
              ANSWER_COLOR,
            ]);
            assert.notEqual(answer, text);
            assert.deepEqual(
              {
                text: seen.colors.text,
                foreground: seen.colors.foreground,
                heading: seen.heading.color,
                answer: seen.answerColor,
                list: seen.listColor,
                ink: seen.colors.ink,
              },
              { text, foreground: text, heading: text, answer, list: answer, ink },
              "text uses the 1ma color, answers at 90%; bb's ink, which surfaces derive from, is unchanged",
            );

            const { menu, shapes, status, ...chrome } = await measureChrome(page, {
              device,
              name,
              threadId: sample,
              threadTitle: THREAD_TITLE,
              statusThreads,
            });
            await assertStatus(status);
            const type = typeOf(seen, chrome);
            const bb = bbType[`${device}-${theme}`];
            assert.ok(bb, "bb's palette was measured first");
            assert.deepEqual(
              type,
              bb,
              `the 1ma palette changes no text size or weight\nactual ${JSON.stringify(type)}\nwanted ${JSON.stringify(bb)}`,
            );
            await assertShapes({ menu, shapes });
            assert.deepEqual(problems, []);
          } finally {
            await context.close();
          }
        });
      }
    }
  }

  // Files dragged over a pane outline the whole pane, as in t3 but in 1ma's
  // colors, with a round "Drop files to attach" pill in the middle that has
  // a menu's shadow (owner, 12.12.2026), and attach to its composer wherever
  // they are dropped; the composer itself keeps still under them. A drop is
  // one undo step. A key typed outside any field types into the composer.
  const dragFiles = async (page, target, type) => {
    const files = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["hello"], "notes.txt", { type: "text/plain" }));
      return transfer;
    });
    await target.dispatchEvent(type, { dataTransfer: files });
  };
  const checkFileDrop = async (page, { pane, outside, name, theme }) => {
    const overlay = pane.locator("[data-composer-file-drop-overlay]");
    const pill = overlay.locator("[data-composer-file-drop-pill]");
    const form = pane.locator("[data-promptbox]").first();
    const editor = form.locator('[contenteditable="true"]').first();
    const restingOf = () =>
      form.evaluate((node) => {
        const style = getComputedStyle(node);
        return { shadow: style.boxShadow, background: style.backgroundImage };
      });
    const resting = await restingOf();
    const menuShadow = layersOf((await shadowsOf(page, [SHADOW[theme].menu]))[0]);
    await dragFiles(page, outside, "dragenter");
    await dragFiles(page, outside, "dragover");
    await overlay.waitFor({ timeout: 10 * SECOND });
    const drawn = await page.evaluate(
      ([paneNode, overlayNode, formNode, pillNode]) => {
        const probe = document.createElement("span");
        probe.style.borderColor = "color-mix(in oklab, var(--primary) 60%, transparent)";
        document.body.append(probe);
        const wanted = getComputedStyle(probe).borderTopColor;
        probe.remove();
        const style = getComputedStyle(overlayNode);
        const box = overlayNode.getBoundingClientRect();
        const paneBox = paneNode.getBoundingClientRect();
        const formBox = formNode.getBoundingClientRect();
        const pillBox = pillNode.getBoundingClientRect();
        const pillStyle = getComputedStyle(pillNode);
        return {
          border: `${style.borderTopWidth} ${style.borderTopStyle}`,
          color: style.borderTopColor === wanted,
          radius: style.borderTopLeftRadius,
          text: overlayNode.textContent,
          inset: [Math.round(box.left - paneBox.left), Math.round(paneBox.right - box.right)],
          coversComposer:
            box.left <= formBox.left &&
            box.right >= formBox.right &&
            box.bottom >= formBox.bottom - 1,
          pill: {
            radius:
              parseFloat(pillStyle.borderTopLeftRadius) >= pillBox.height / 2
                ? "round"
                : pillStyle.borderTopLeftRadius,
            shadow: pillStyle.boxShadow,
            centred:
              Math.abs(pillBox.left + pillBox.width / 2 - (box.left + box.width / 2)) <= 1 &&
              Math.abs(pillBox.top + pillBox.height / 2 - (box.top + box.height / 2)) <= 1,
          },
        };
      },
      [
        await pane.elementHandle(),
        await overlay.elementHandle(),
        await form.elementHandle(),
        await pill.elementHandle(),
      ],
    );
    drawn.pill.shadow = layersOf(drawn.pill.shadow);
    await shoot(page, `file-drop-${name}`);
    assert.deepEqual(
      drawn,
      {
        border: "2px dashed",
        color: true,
        radius: "16px",
        text: "Drop files to attach",
        inset: [8, 8],
        coversComposer: true,
        pill: { radius: "round", shadow: menuShadow, centred: true },
      },
      "files over the pane outline all of it, composer included, with a dashed primary line and a round pill in the middle",
    );
    await dragFiles(page, form, "dragenter");
    await dragFiles(page, form, "dragover");
    assert.deepEqual(
      { overlay: await overlay.isVisible(), composer: await restingOf() },
      { overlay: true, composer: resting },
      "the composer keeps still while files are over it, and the pane keeps its pill",
    );
    await dragFiles(page, outside, "drop");
    await overlay.waitFor({ state: "detached", timeout: 10 * SECOND });
    const chip = form.getByRole("button", { name: "Remove notes.txt" });
    await chip.waitFor({ timeout: 30 * SECOND });
    assert.deepEqual(await restingOf(), resting, "the composer is unchanged after the drop");
    await editor.click();
    await page.keyboard.press("Control+z");
    await chip.waitFor({ state: "detached", timeout: 10 * SECOND });

    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    });
    await page.keyboard.type("hi");
    assert.deepEqual(
      await editor.evaluate((node) => ({
        text: node.textContent,
        focused: node.contains(document.activeElement),
      })),
      { text: "hi", focused: true },
      "keys typed outside any field go into the composer",
    );
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
  };

  // A composer outside any such pane, as on the New plugin page, names the
  // drop with the same pill over itself (review of #135, 13.12.2026).
  const checkComposerDrop = async (page, { name }) => {
    const form = page.locator("[data-promptbox]").first();
    await form.waitFor({ timeout: 30 * SECOND });
    const restingOf = () =>
      form.evaluate((node) => {
        const style = getComputedStyle(node);
        return {
          shadow: style.boxShadow,
          background: style.backgroundImage,
          border: style.borderTopColor,
        };
      });
    const resting = await restingOf();
    const overlay = form.locator("[data-composer-file-drop-overlay]");
    await dragFiles(page, form, "dragenter");
    await dragFiles(page, form, "dragover");
    await overlay.waitFor({ timeout: 10 * SECOND });
    const drawn = await form.evaluate((formNode) => {
      const overlayNode = formNode.querySelector("[data-composer-file-drop-overlay]");
      const pills = document.querySelectorAll("[data-composer-file-drop-pill]");
      const box = overlayNode.getBoundingClientRect();
      const formBox = formNode.getBoundingClientRect();
      const pillBox = pills[0].getBoundingClientRect();
      return {
        pills: pills.length,
        text: overlayNode.textContent,
        insideComposer:
          box.left >= formBox.left &&
          box.right <= formBox.right &&
          box.top >= formBox.top &&
          box.bottom <= formBox.bottom,
        centred:
          Math.abs(pillBox.left + pillBox.width / 2 - (box.left + box.width / 2)) <= 1 &&
          Math.abs(pillBox.top + pillBox.height / 2 - (box.top + box.height / 2)) <= 1,
      };
    });
    await shoot(page, `file-drop-${name}`);
    assert.deepEqual(
      { drawn, composer: await restingOf() },
      {
        drawn: { pills: 1, text: "Drop files to attach", insideComposer: true, centred: true },
        composer: resting,
      },
      "files over a composer outside a pane show one pill in its middle and leave the composer as it was",
    );
    await dragFiles(page, form, "drop");
    await overlay.waitFor({ state: "detached", timeout: 10 * SECOND });
    const chip = form.getByRole("button", { name: "Remove notes.txt" });
    await chip.waitFor({ timeout: 30 * SECOND });
    assert.equal(await chip.count(), 1, "one drop attaches the file once");
    assert.deepEqual(await restingOf(), resting, "the composer is unchanged after the drop");
  };

  for (const theme of ["light", "dark"]) {
    it(`attaches files dropped anywhere in a thread or the New thread home, names a drop on the New plugin composer, and types into the composer from anywhere, in the ${theme} theme`, async () => {
      usePalette(PALETTE);
      const { context, page, problems } = await openThread(browser, {
        device: "desktop",
        theme,
        threadId: sample,
      });
      try {
        await waitPalette(page, PALETTE);
        await checkFileDrop(page, {
          pane: page.locator("[data-thread-window]").first(),
          outside: page.locator(ANSWER).first(),
          name: `thread-${theme}`,
          theme,
        });
        await page.goto(server.url);
        const home = page.locator('[data-testid="root-compose-compact-home"]');
        await home
          .locator("[data-promptbox]")
          .first()
          .waitFor({ timeout: 30 * SECOND });
        await checkFileDrop(page, {
          pane: page.locator(
            '[data-composer-file-drop-zone]:has([data-testid="root-compose-compact-home"])',
          ),
          outside: home,
          name: `home-${theme}`,
          theme,
        });
        await page.goto(`${server.url}/plugins?view=create`);
        await checkComposerDrop(page, { name: `new-plugin-${theme}` });
        assert.deepEqual(problems, []);
      } finally {
        await context.close();
      }
    });
  }
});

// Owner, 11.12.2026 (D9): a plugin made in 1ma takes its components from
// 1ma's registry, the one this build was prepared with, so they carry 1ma's
// corners, shadows and type instead of bb's.
describe("components for a plugin made in 1ma", () => {
  it("come from the registry committed with this build", async () => {
    const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
    assert.equal(commit.status, 0, commit.stderr);
    const url = `https://raw.githubusercontent.com/1ma-ai/1ma/${commit.stdout.trim()}/desktop/registry/r/{name}.json`;
    const dir = mkdtempSync(path.join(tmpdir(), "1ma-plugin-new-"));
    try {
      server.bb(["plugin", "new", "registry-probe"], { cwd: dir });
      const components = JSON.parse(
        readFileSync(path.join(dir, "bb-plugin-registry-probe", "components.json"), "utf8"),
      );
      assert.deepEqual(components.registries, { "@bb": url });
      for (const name of ["button", "dialog", "card"]) {
        const response = await fetch(url.replace("{name}", name));
        assert.equal(response.status, 200, `${name}: ${response.status}`);
        assert.deepEqual(
          await response.json(),
          JSON.parse(readFileSync(path.join(repo, `desktop/registry/r/${name}.json`), "utf8")),
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the webhook gateway in front of the server", () => {
  const gw = {};
  const status = () => JSON.parse(server.bb(["gateway", "status", "--json"]));
  const samplesOf = async (routineId) =>
    (await rpc("bots.v2.routine", { routineId })).events.samples;
  // An event routine in setup, its address freshly issued. The owner's own
  // task creates one without a card: it is off until its conditions are set.
  async function eventRoutine(owner, bot, name) {
    await say(
      owner,
      stubCall("routine_create", {
        bot: bot.id,
        name,
        message: "[stub:reply hook]",
        onEvent: true,
      }),
    );
    const routine = await waitFor(`the routine «${name}»`, 60 * SECOND, async () =>
      (await rpc("bots.v2.routines", {})).routines.find((r) => r.name === name),
    ).catch(async (error) => {
      throw new Error(
        `${error.message}\n${diagnose({ routines: await rpc("bots.v2.routines", {}), thread: await thread(owner) })}`,
      );
    });
    await waitStatus(owner, "idle");
    const { address } = await rpc("bots.v2.newRoutineAddress", { routineId: routine.id });
    const pathname = new URL(address).pathname;
    const [, , id, token] = pathname.split("/");
    assert.equal(id, routine.id);
    return { id, token, path: pathname };
  }
  const logsHolding = (text) =>
    [
      server.logFile,
      ...readdirSync(path.join(server.dataDir, "logs")).map((name) =>
        path.join(server.dataDir, "logs", name),
      ),
      ...logFiles(),
    ].filter((file) => {
      try {
        return readFileSync(file, "utf8").includes(text);
      } catch {
        return false;
      }
    });

  before(async () => {
    gw.config = await startServers();
    server.installPlugin(gatewayDir);
    writeConfig(status().configFile, gw.config);
    server.bb(["plugin", "reload", GATEWAY]);
    await waitFor(
      "frpc and Caddy to run",
      180 * SECOND,
      async () => {
        const { children } = status();
        return children.frpc.state === "running" && children.caddy.state === "running";
      },
      2 * SECOND,
    ).catch((error) => {
      throw new Error(`${error.message}\n${JSON.stringify(status())}`);
    });
    gw.trust = await issuingRoot(gw.config.pebbleCa);
    // Caddy gets its certificate from Pebble, which checks the name through frps and the tunnel.
    await waitFor(
      `a certificate for ${DOMAIN}`,
      300 * SECOND,
      async () => {
        try {
          return (await send(gw.trust, "/", { method: "GET" })).status === 404;
        } catch {
          return false;
        }
      },
      5_000,
    );

    gw.bot = await rpc("bots.v2.create", {
      name: "Receiver",
      newChat: {
        projectId: projects.alpha,
        execution: { providerId: STUB_PROVIDER, model: STUB_MODEL, reasoningLevel: "medium" },
        permissionMode: "accept-edits",
        workplace: "folder",
      },
    });
    gw.owner = await startConversation(gw.bot, "[stub:reply receiver-ready]");
    await waitTurns(gw.owner, 1);
    await waitStatus(gw.owner, "idle");
    gw.a = await eventRoutine(gw.owner, gw.bot, "Gateway hook A");
    gw.b = await eventRoutine(gw.owner, gw.bot, "Gateway hook B");
  });
  after(() => stopServers());

  it("carries an event from the public name to the routine in its address, where it becomes a sample", async () => {
    const body = JSON.stringify({ event: "push", n: 1 });
    const answer = await send(gw.trust, gw.a.path, { body });
    assert.equal(answer.status, 202, answer.body);
    assert.deepEqual(JSON.parse(answer.body), { status: "sample" });
    const samples = await samplesOf(gw.a.id);
    assert.equal(samples.length, 1, JSON.stringify(samples));
    assert.equal(samples[0].size, Buffer.byteLength(body));
  });

  it("takes the routine and token only from the address, whatever headers the sender adds", async () => {
    const answer = await send(gw.trust, gw.a.path, {
      body: JSON.stringify({ event: "conflict" }),
      headers: { "x-1ma-routine": gw.b.id, "x-1ma-token": gw.b.token },
    });
    assert.equal(answer.status, 202, answer.body);
    assert.equal((await samplesOf(gw.a.id)).length, 2);
    assert.equal((await samplesOf(gw.b.id)).length, 0);
  });

  it("answers 404 to every other address and method through the name, and 413 to a body over 64 KB", async () => {
    const a = { "x-1ma-routine": gw.a.id, "x-1ma-token": gw.a.token };
    for (const [pathname, method, headers] of [
      ["/api/v1/threads?limit=1", "GET", {}],
      ["/api/v1/plugins/1ma-bots/http/hooks", "POST", a],
      [`${gw.a.path}/more`, "POST", {}],
      [`/h/${gw.a.id}`, "POST", a],
      [gw.a.path, "PUT", {}],
    ]) {
      const answer = await send(gw.trust, pathname, { method, headers, body: "{}" });
      assert.equal(answer.status, 404, `${method} ${pathname}: ${answer.status} ${answer.body}`);
    }
    assert.equal((await send(gw.trust, gw.a.path, { method: "GET" })).status, 405);
    const big = JSON.stringify({ pad: "x".repeat(70_000) });
    assert.equal((await send(gw.trust, gw.a.path, { body: big })).status, 413);
    assert.equal((await samplesOf(gw.a.id)).length, 2);
  });

  it("holds a delivery while the bots plugin is not running and hands it over once it is back", async () => {
    // Exactly the largest body the intake takes, so the gateway must have kept all of it.
    const frame = JSON.stringify({ event: "while-reloading", pad: "" });
    const body = JSON.stringify({
      event: "while-reloading",
      pad: "r".repeat(65_536 - frame.length),
    });
    assert.equal(Buffer.byteLength(body), 65_536);
    server.bb(["plugin", "disable", BOTS]);
    let delivered;
    try {
      const direct = await fetch(`${server.url}/api/v1/plugins/${BOTS}/http/hooks`, {
        method: "POST",
        headers: { "x-1ma-routine": gw.a.id, "x-1ma-token": gw.a.token },
        body: "{}",
      });
      assert.equal(direct.status, 503, "bb answers 503 while the plugin is not running");
      delivered = send(gw.trust, gw.a.path, { body });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    } finally {
      server.bb(["plugin", "enable", BOTS]);
    }
    const answer = await delivered;
    assert.equal(answer.status, 202, answer.body);
    const samples = await samplesOf(gw.a.id);
    assert.equal(samples.length, 3, JSON.stringify(samples));
    assert.ok(samples.some((sample) => sample.size === Buffer.byteLength(body)));
  });

  it("connects a GitHub routine through gh, takes GitHub's signed events through the name and runs once per delivery", async () => {
    const ghState = () => {
      const file = path.join(path.dirname(stubLog), "gh.json");
      return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { hooks: [] };
    };
    const ghCalls = () => {
      const file = path.join(path.dirname(stubLog), "gh.log");
      return existsSync(file)
        ? readFileSync(file, "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => JSON.parse(line))
        : [];
    };
    const name = "GitHub issues";
    await say(
      gw.owner,
      stubCall("routine_create", {
        bot: gw.bot.id,
        name,
        message: "[stub:reply github-run]",
        onEvent: true,
        github: { repo: "e2e/site", events: ["issues"] },
      }),
    );
    const routine = await waitFor(`the routine «${name}»`, 60 * SECOND, async () =>
      (await rpc("bots.v2.routines", {})).routines.find((r) => r.name === name),
    );
    await waitStatus(gw.owner, "idle");
    await say(gw.owner, stubCall("routine_github_connect", { routine: routine.id }));
    const hook = await waitFor(
      "the webhook in e2e/site",
      60 * SECOND,
      async () => ghState().hooks[0],
    );
    await waitStatus(gw.owner, "idle");
    const { pathname } = new URL(hook.config.url);
    const token = pathname.split("/").at(-1);
    assert.equal(pathname.split("/")[2], routine.id);
    assert.deepEqual(hook.events, ["issues"]);
    for (const call of ghCalls()) {
      assert.ok(!call.args.join(" ").includes(token), "no address in gh's arguments");
      assert.ok(!call.args.join(" ").includes(hook.config.secret), "no secret in gh's arguments");
    }
    assert.deepEqual(logsHolding(token), []);
    assert.deepEqual(logsHolding(hook.config.secret), []);

    const fromGitHub = (event, body, delivery = randomUUID(), secret = hook.config.secret) =>
      send(gw.trust, pathname, {
        body,
        headers: {
          "x-github-event": event,
          "x-github-delivery": delivery,
          "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
        },
      });
    const opened = JSON.stringify({ action: "opened", issue: { title: "Broken form" } });
    assert.equal((await fromGitHub("ping", JSON.stringify({ zen: "Hi" }))).status, 202);
    assert.equal((await fromGitHub("issues", opened)).status, 202);
    assert.equal((await fromGitHub("issues", opened, randomUUID(), "wrong")).status, 404);
    assert.equal((await samplesOf(routine.id)).length, 2);

    await say(
      gw.owner,
      stubCall("routine_update", {
        routine: routine.id,
        where: [{ path: "body.action", op: "=", values: ["opened"] }],
        pick: ["body.issue.title"],
      }),
    );
    const card = await waitFor("the card to turn the routine on", 60 * SECOND, async () =>
      (await server.api("GET", `/threads/${gw.owner}/interactions`)).find(
        (each) => each.status === "pending",
      ),
    );
    await server.api("POST", `/threads/${gw.owner}/interactions/${card.id}/respond`, {
      value: { answers: { routine: { selected: ["yes"] } } },
    });
    await waitFor(
      "the routine to be on",
      60 * SECOND,
      async () => (await rpc("bots.v2.routine", { routineId: routine.id })).enabled,
    );
    const delivery = randomUUID();
    const first = await fromGitHub("issues", opened, delivery);
    const taken = JSON.parse(first.body);
    assert.equal(taken.status, "queued", first.body);
    assert.match(taken.eventId, /\S/u, first.body);
    const again = await fromGitHub("issues", opened, delivery);
    assert.deepEqual(JSON.parse(again.body), { status: "duplicate" });
    const ran = await waitFor("one run of the routine", 120 * SECOND, async () => {
      const { runs } = await rpc("bots.v2.routine", { routineId: routine.id });
      return runs.length > 0 && runs[0].threadId !== null ? runs : null;
    });
    assert.equal(ran.length, 1, JSON.stringify(ran));

    await rpc("bots.v2.removeRoutine", { routineId: routine.id });
    assert.deepEqual(ghState().hooks, []);
  });

  it("lets nobody with the gateway's token register a TCP, UDP or other-domain proxy on frps", async () => {
    const output = await foreignClient(
      gw.config,
      `[[proxies]]
name = "probe-tcp"
type = "tcp"
localIP = "127.0.0.1"
localPort = 22
remotePort = 9000

[[proxies]]
name = "probe-udp"
type = "udp"
localIP = "127.0.0.1"
localPort = 53
remotePort = 9001

[[proxies]]
name = "probe-other"
type = "https"
localIP = "127.0.0.1"
localPort = 443
customDomains = ["other.gateway.test"]
`,
    );
    assert.match(output, /probe-tcp[^\n]*only https proxies are allowed/, output);
    assert.match(output, /probe-udp[^\n]*only https proxies are allowed/, output);
    assert.match(output, /probe-other[^\n]*only the gateway's domain is allowed/, output);
    assert.equal(await portOpen(9000), false);
  });

  it("writes no token into any log, also when a request is refused or cut off", async () => {
    const canary = `canary${"Q".repeat(37)}`;
    await send(gw.trust, `/h/${gw.a.id}/${canary}`, { body: "{}" });
    await send(gw.trust, `/nothing/${canary}`, { method: "GET" });
    await send(gw.trust, `/h/${gw.a.id}/${canary}`, {
      body: JSON.stringify({ pad: "x".repeat(70_000) }),
    });
    await abortedSend(gw.trust, `/h/${gw.a.id}/${canary}`, { "x-1ma-token": canary });
    await abortedSend(gw.trust, gw.a.path, {});
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.deepEqual(logsHolding(canary), []);
    assert.deepEqual(logsHolding(gw.a.token), []);
  });
});
