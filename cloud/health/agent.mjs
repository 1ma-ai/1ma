import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { homeOwner } from "./polls.mjs";
import defaults from "./config.json" with { type: "json" };

function publish(file, record, mode) {
  const temp = file + ".new";
  writeFileSync(temp, JSON.stringify(record) + "\n", { mode, flush: true });
  chmodSync(temp, mode);
  renameSync(temp, file);
}

const unavailable = { code: "unavailable" };
function check(read) {
  try {
    return read();
  } catch {
    return unavailable;
  }
}

async function probe(request, url, expected) {
  try {
    const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(3000) });
    await response.body?.cancel();
    return { code: response.status === expected ? "ok" : "down" };
  } catch {
    return { code: "down" };
  }
}

const options = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "ignore"],
  timeout: 8000,
  killSignal: "SIGKILL",
  maxBuffer: 65536,
};

function readPolls(config, command, stat) {
  const { uid, gid } = homeOwner(config.home, stat);
  return command(process.execPath, [join(import.meta.dirname, "polls.mjs")], {
    ...options,
    uid,
    gid,
    env: {
      HOME: config.home,
      BB_DATA_DIR: join(config.home, "data"),
      BB_SERVER_URL: config.server,
      PATH: "/usr/bin:/bin",
    },
  });
}

function telegram(config, command, stat) {
  let output;
  try {
    output = readPolls(config, command, stat);
  } catch (error) {
    return { ...unavailable, reason: error?.code === "ETIMEDOUT" ? "timeout" : "exit" };
  }
  let polls;
  try {
    polls = JSON.parse(output);
  } catch {
    return { ...unavailable, reason: "json" };
  }
  const invalid = { ...unavailable, reason: "row" };
  if (!Array.isArray(polls)) return invalid;
  let ageSeconds = 0;
  let code = "ok";
  for (const poll of polls) {
    if (
      !Number.isSafeInteger(poll?.ageSeconds) ||
      poll.ageSeconds < 0 ||
      !["polling", "starting", "stopped", "paused", "network"].includes(poll.state)
    )
      return invalid;
    if (poll.state === "paused") {
      if (code === "ok") code = "paused";
      continue;
    }
    ageSeconds = Math.max(ageSeconds, poll.ageSeconds);
    if (code === "stale") continue;
    if (poll.ageSeconds > 300 && poll.state !== "network" && poll.state !== "stopped")
      code = "stale";
    else if (poll.state === "stopped") code = "stopped";
    else if (poll.state === "network" && poll.ageSeconds > 300 && code !== "stopped")
      code = "network";
    else if (["network", "starting"].includes(poll.state) && code === "ok") code = "starting";
  }
  return { code, count: polls.length, ageSeconds };
}

function spending(config, time) {
  const {
    policy: { context, input, output, limit },
  } = JSON.parse(readFileSync(config.proxyConfig, "utf8"));
  const ceiling = context * Math.max(input, output);
  if (![context, input, output, limit, ceiling].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error();
  const month = new Date(time * 1000).toISOString().slice(0, 7);
  const db = new DatabaseSync(config.ledger, { readOnly: true, timeout: 1500 });
  try {
    const { spent, latest } = db
      .prepare(`SELECT coalesce(sum(cost),0) AS spent,
      (SELECT outcome FROM usage WHERE outcome != 'reserved' ORDER BY rowid DESC LIMIT 1) AS latest
      FROM usage WHERE time>=? AND time<?`)
      .get(month, month + "Z");
    return {
      key: { code: latest === "key-refused" ? "key-refused" : "ok" },
      budget: { code: spent > limit - ceiling ? "exhausted" : "ok" },
    };
  } finally {
    db.close();
  }
}

function backup(path, time) {
  let text;
  let awaitingFirst = false;
  try {
    text = readFileSync(path, "utf8").trim();
  } catch (error) {
    if (error.code !== "ENOENT") return unavailable;
    text = readFileSync(join(dirname(path), "installed-at"), "utf8").trim();
    awaitingFirst = true;
  }
  const ageSeconds = time - Number(text);
  if (!/^\d+$/u.test(text) || !Number.isSafeInteger(ageSeconds) || ageSeconds < 0)
    return unavailable;
  if (ageSeconds > 36 * 3600) return { code: "stale", ageSeconds };
  return awaitingFirst ? { code: "unknown" } : { code: "ok", ageSeconds };
}

function publicRepair(repair, config) {
  if (!repair) return null;
  const { unit, time, fixed } = repair;
  if (
    ![config.serverUnit, config.proxyUnit].includes(unit) ||
    !Number.isSafeInteger(time) ||
    ![true, false, null].includes(fixed)
  )
    return null;
  return { unit, time, fixed };
}

function previous(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { misses: 0, attempts: { server: [], proxy: [] }, lastRepair: null };
  }
}

export async function run(
  config,
  time,
  { request = fetch, command = execFileSync, disk = statfsSync, stat } = {},
) {
  const path = join(config.directory, "state.json");
  const state = previous(path);
  const [server, proxy] = await Promise.all([
    probe(request, config.server + "/health", 200),
    probe(request, config.proxy + "/", 405),
  ]);
  const costs = check(() => spending(config, time));
  const checks = {
    server,
    proxy,
    telegram: server.code === "ok" ? telegram(config, command, stat) : unavailable,
    key: costs.key ?? unavailable,
    budget: costs.budget ?? unavailable,
    memory: check(() => {
      const count = Number(/^oom_kill\s+(\d+)$/mu.exec(readFileSync(config.memory, "utf8"))?.[1]);
      if (!Number.isSafeInteger(count)) return unavailable;
      return { code: count > state.oom ? "oom-kill" : "ok", count };
    }),
    disk: check(() => {
      const { bavail, blocks } = disk(config.home);
      if (!(blocks > 0 && bavail >= 0)) return unavailable;
      return {
        code: bavail * 10 < blocks ? "low" : "ok",
        freePercent: Math.floor((100 * bavail) / blocks),
      };
    }),
    backup: check(() => backup(config.backup, time)),
  };
  if (checks.memory.count !== undefined) state.oom = checks.memory.count;
  state.misses = server.code === "ok" ? 0 : state.misses + 1;
  const repair = state.lastRepair;
  if (repair?.fixed === null) {
    repair.fixed =
      repair.unit === config.serverUnit
        ? server.code === "ok" && checks.telegram.code === "ok"
        : proxy.code === "ok";
  }

  function restart(target, unit, ready) {
    const attempts = state.attempts[target].filter((at) => time - at < 3600);
    if (attempts.length >= 3) {
      checks[target].code = "restart-loop";
      return;
    }
    if (!ready) return;
    if (target === "server") state.misses = 0;
    state.attempts[target] = [...attempts, time];
    state.lastRepair = { unit, time, fixed: null };
    // Reserve the attempt before asking systemd, even if this process dies mid-request.
    publish(path, state, 0o600);
    try {
      command("/usr/bin/systemctl", ["--no-block", "restart", unit], options);
    } catch {
      checks[target].code = "restart-failed";
    }
  }

  const stalled = checks.telegram.code === "stale";
  if (server.code === "down" || stalled)
    restart("server", config.serverUnit, state.misses >= 2 || stalled);
  if (proxy.code === "down") restart("proxy", config.proxyUnit, true);
  publish(path, state, 0o600);
  const green = Object.values(checks).every(({ code }) =>
    ["ok", "unknown", "starting", "paused"].includes(code),
  );
  publish(
    join(config.directory, "status.json"),
    {
      time,
      overall: green ? "ok" : "red",
      checks,
      lastRepair: publicRepair(state.lastRepair, config),
    },
    0o644,
  );
}

if (import.meta.main) await run(defaults, Math.floor(Date.now() / 1000));
