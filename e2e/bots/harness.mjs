import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { Fleet, STUB_MODEL, STUB_PROVIDER, requireEnv, waitFor } from "../lib/servers.mjs";
import { SLACK_ALLOW_BASE, SLACK_API_BASE } from "./slack.mjs";
import { TELEGRAM_API_BASE } from "./telegram.mjs";

export const BOTS = "1ma-bots";
export const SIDEBAR = "1ma-sidebar";
const scratch = requireEnv("E2E_ROOT");
const root = path.join(scratch, "bots");
export const screenshotDir = path.join(root, "screenshots");
export const stubLog = path.join(root, "stub.log");
// A project's folder; tasks of a bot with the "folder" workplace work in it.
export const repoDir = (name) => path.join(root, "repos", name);

// Lets a turn held by [stub:until NAME] go on.
export function signal(name) {
  const dir = path.join(root, "signals");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), "");
}
// The 1ma server packages the tests run: the pinned release
// (e2e/lib/install-server.mjs) and the package the workflow builds from this
// commit, with this commit's Bots and Sidebar built in as users get them.
export const packages = {
  released: path.join(scratch, "server-package"),
  built: requireEnv("E2E_BUILT_SERVER_DIR"),
};

export const fleet = new Fleet({ root, packageDir: packages.released });
// bb's custom ACP agents have no fork support. Exercise its fork-capable omp
// registration against the same offline agent used for ordinary conversations.
export const server = fleet.add("bots", {
  env: {
    // bb 0.51's first-run setup has no skip button; the server marks it done.
    BB_SKIP_ONBOARDING: "1",
    PATH: `${path.join(import.meta.dirname, "bin")}${path.delimiter}${process.env.PATH}`,
    E2E_STUB_LOG: stubLog,
    E2E_TELEGRAM_API_BASE: TELEGRAM_API_BASE,
    E2E_SLACK_API_BASE: SLACK_API_BASE,
    E2E_SLACK_ALLOW_BASE: SLACK_ALLOW_BASE,
  },
});
export const projects = {};

export function stubRecords() {
  if (!existsSync(stubLog)) return [];
  return readFileSync(stubLog, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

export const rpc = (method, input) => server.rpc(BOTS, method, input);

// The plugins by id once Bots and Sidebar run built into `packageDir`: a
// plugin installed from a folder, or one from the other package, fails.
export async function builtIn(packageDir) {
  const where = realpathSync(packageDir) + path.sep;
  return waitFor(`${BOTS} and ${SIDEBAR} built into ${packageDir}`, 120_000, async () => {
    const { plugins } = await server.api("GET", "/plugins");
    const byId = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    for (const id of [BOTS, SIDEBAR]) {
      const plugin = byId.get(id);
      if (plugin?.status !== "running") return false;
      if (plugin.source !== `builtin:${id}` || !realpathSync(plugin.rootDir).startsWith(where))
        throw new Error(`${id} comes from ${plugin.source} at ${plugin.rootDir}`);
    }
    return byId;
  });
}

// The server starts on the released package, `onReleased` leaves data there,
// and the server is updated to the built package on the same data folder, as
// a user's server is updated. Every test then runs on the built package.
export async function setUp(onReleased) {
  await fleet.startAll();
  await builtIn(packages.released);
  server.registerStubAgent(stubLog);
  projects.alpha = await server.createProject("Alpha", repoDir("alpha"));
  projects.beta = await server.createProject("Beta", repoDir("beta"));
  await onReleased();
  await server.stop();
  server.packageDir = packages.built;
  server.start();
  await server.waitReady();
  await builtIn(packages.built);
}

export async function createBot(name, fields = {}) {
  const { revision: _revision, ...bot } = await rpc("bots.v1.create", { name, ...fields });
  return bot;
}

export async function startConversation(bot, text, projectId = projects.alpha, more = {}) {
  const { threadId } = await rpc("bots.v1.startThread", {
    botId: bot.id,
    request: {
      projectId,
      providerId: STUB_PROVIDER,
      model: STUB_MODEL,
      environment: { type: "project-default" },
      ...more,
      input: [{ type: "text", text, mentions: [] }],
    },
  });
  return threadId;
}

export function regularThread(projectId, title, prompt = "[stub:reply plain]", more = []) {
  return server.bbJson([
    "thread",
    "spawn",
    "--project",
    projectId,
    "--provider",
    STUB_PROVIDER,
    "--model",
    STUB_MODEL,
    "--prompt",
    prompt,
    "--title",
    title,
    ...more,
  ]).id;
}

export const rename = (threadId, title) => server.api("PATCH", `/threads/${threadId}`, { title });
export const thread = (threadId) => server.api("GET", `/threads/${threadId}`);

const eventsOf = (threadId, ...types) =>
  server.api("GET", `/threads/${threadId}/events?types=${types.join(",")}&limit=100`);

export const turnsDone = async (threadId) => (await eventsOf(threadId, "turn/completed")).length;

export const waitTurns = (threadId, count, timeoutMs = 120_000) =>
  waitFor(
    `${count} finished turn(s) in ${threadId}`,
    timeoutMs,
    async () => (await turnsDone(threadId)) >= count,
  );

// The turn bb itself gives a conversation to tell it about its sub-thread.
export const waitNotice = (threadId, kind, childId) =>
  waitFor(`the end of the ${kind} turn of ${threadId} about ${childId}`, 120_000, async () => {
    const events = await eventsOf(
      threadId,
      "client/turn/requested",
      "turn/input/accepted",
      "turn/completed",
    );
    const notice = events.find(
      ({ type, data }) =>
        type === "client/turn/requested" &&
        data.systemMessageKind === kind &&
        data.systemMessageSubject?.threadId === childId,
    );
    const taken = events.find(
      ({ type, data }) =>
        type === "turn/input/accepted" && data.clientRequestId === notice?.data.requestId,
    );
    return events.some(
      ({ type, scope }) => type === "turn/completed" && scope.turnId === taken?.scope.turnId,
    );
  });

export const waitStatus = (threadId, status, timeoutMs = 60_000) =>
  waitFor(
    `thread ${threadId} to be ${status}`,
    timeoutMs,
    async () => (await thread(threadId)).status === status,
  );

export function say(threadId, text) {
  return server.api("POST", `/threads/${threadId}/send`, {
    mode: "auto",
    input: [{ type: "text", text, mentions: [] }],
  });
}

// A bot's conversations in its order.
export async function conversations(botId) {
  const { threads } = await rpc("bots.v2.threads", { botId });
  return threads.map(({ threadId, completed, startedFromBot }) => ({
    threadId,
    completed,
    startedFromBot,
  }));
}

export async function completedOf(botId, threadId) {
  const row = (await conversations(botId)).find((t) => t.threadId === threadId);
  if (row === undefined) throw new Error(`${threadId} is not listed under bot ${botId}`);
  return row.completed;
}

export function stubCall(tool, args) {
  return `[stub:call ${tool} ${JSON.stringify(args)}]`;
}

// What a failed wait needs to be read from the log alone.
export function diagnose(extra = {}) {
  return JSON.stringify(
    {
      ...extra,
      stub: stubRecords()
        .slice(-12)
        .map((entry) => ({ ...entry, text: entry.text?.slice(-400) })),
    },
    null,
    1,
  );
}

function pluginDatabase() {
  const walk = (dir) =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return /\.(db|sqlite3?)$/.test(entry.name) ? [full] : [];
    });
  for (const file of walk(server.dataDir)) {
    const db = new DatabaseSync(file, { readOnly: true });
    const found = db.prepare("SELECT name FROM sqlite_master WHERE name = 'thread_chains'").get();
    if (found !== undefined) return db;
    db.close();
  }
  throw new Error(`no 1ma-bots database under ${server.dataDir}`);
}

export function hiddenOf(botId) {
  const db = pluginDatabase();
  try {
    const row = db
      .prepare("SELECT hidden, hidden_at AS hiddenAt FROM bots WHERE id = ?")
      .get(botId);
    return { hidden: row.hidden === 1, hiddenAt: row.hiddenAt };
  } finally {
    db.close();
  }
}

// The exchange a conversation belongs to and the letters waiting for it, read
// from the plugin's own tables: the contract does not expose them.
export function exchangeOf(threadId) {
  const db = pluginDatabase();
  try {
    const chain = db
      .prepare(
        `SELECT chains.id AS id, chains.letters AS letters FROM thread_chains
         JOIN chains ON chains.id = thread_chains.chain_id WHERE thread_chains.thread_id = ?`,
      )
      .get(threadId);
    const waiting = db
      .prepare("SELECT COUNT(*) AS n FROM pending_letters WHERE to_thread = ?")
      .get(threadId);
    return { chain: chain ?? null, waiting: waiting.n };
  } finally {
    db.close();
  }
}
