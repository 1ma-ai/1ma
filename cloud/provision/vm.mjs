import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  rmSync,
  closeSync,
  constants,
  openSync,
  readSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  assistantVersion,
  forced,
  priorities,
  projectHealth,
  receipt,
  units,
} from "./operations.mjs";

const root = "/opt/company/";
const url = "http://127.0.0.1:38886";
const home = "/var/lib/1ma";
const options = {
  encoding: "utf8",
  stdio: ["pipe", "pipe", "ignore"],
  maxBuffer: 65536,
  timeout: 10000,
  env: { PATH: "/usr/bin:/bin" },
};

export function readHealth(path) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const bytes = Buffer.alloc(8193);
      const size = readSync(fd, bytes);
      if (size === bytes.length) return "unknown";
      return projectHealth(JSON.parse(bytes.toString("utf8", 0, size)));
    } finally {
      closeSync(fd);
    }
  } catch {
    return "unknown";
  }
}

export function diagnostics(lines, run = execFileSync) {
  const components = units.filter((unit) => unit !== "1ma-gate@.service");
  const states = components.map((unit) => {
    const text = run("systemctl", ["show", unit, "-p", "ActiveState", "-p", "NRestarts"], options);
    return {
      unit,
      state: /^ActiveState=(\w+)$/m.exec(text)?.[1] ?? "unknown",
      restarts: Number(/^NRestarts=(\d+)$/m.exec(text)?.[1] ?? 0),
    };
  });
  const journal = run(
    "journalctl",
    [
      "--no-pager",
      "-o",
      "json",
      "--output-fields=_SYSTEMD_UNIT,PRIORITY",
      "-p",
      "err",
      "-n",
      String(lines),
      ...components.flatMap((unit) => ["-u", unit]),
    ],
    options,
  );
  const errors = [];
  for (const line of journal.trim().split("\n")) {
    if (!line) continue;
    const { _SYSTEMD_UNIT: unit, PRIORITY: priority } = JSON.parse(line);
    if (components.includes(unit) && /^[0-3]$/.test(priority))
      errors.push({ unit, code: priorities[Number(priority)] });
  }
  return receipt({ op: "diagnostics", lines }, { units: states, errors });
}

async function project(sdk) {
  const path = home + "/team";
  const hosts = (await sdk.hosts.list()).filter((h) => h.status === "connected");
  if (hosts.length !== 1) throw Error();
  const hostId = hosts[0].id;
  const found = (await sdk.projects.list()).find((p) =>
    p.sources.some((s) => s.hostId === hostId && s.path === path),
  );
  if (found) return found.id;
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const result = await sdk.projects.create({
    name: "Team",
    source: { type: "local_path", path, hostId },
  });
  return result.id;
}
function connectorCli(args) {
  return JSON.parse(
    execFileSync(
      process.execPath,
      [root + "service/node_modules/bb-app/dist/bb.js", "bot", "connector", ...args],
      { ...options, env: process.env, cwd: home },
    ),
  );
}

export async function manage(input, sdk, agents, token, connector = connectorCli) {
  const rpc = (method, args) =>
    sdk.plugins.callRpc({
      pluginId: "1ma-bots",
      method: "bots.v2." + method,
      input: args,
      outputSchema: { parse: (value) => value },
    });
  if (input.op === "connector_add") {
    const { bots } = await rpc("list", {});
    if (bots.length !== 1 || !/^bot_[0-9a-f]{16}$/.test(bots[0].id)) throw Error();
    const botId = bots[0].id;
    const { ticket, file } = connector(["prepare", botId]);
    if (!/^[a-f0-9]{32}$/.test(ticket) || !file.endsWith("/" + botId + "." + ticket + ".env"))
      throw Error();
    writeFileSync(file, input.content, { flag: "wx", mode: 0o600 });
    try {
      if (connector(["provision", botId, input.kind, ticket]).ok !== true) throw Error();
      return { ok: true };
    } finally {
      rmSync(file, { force: true });
    }
  }
  if (input.op === "pause" || input.op === "resume") {
    const paused = input.op === "pause";
    const result = await rpc("setIntake", { paused });
    if (result.paused !== paused) throw Error();
    return { ok: true };
  }
  if (["enrollment", "key_link"].includes(input.op)) {
    const { bots } = await rpc("list", {});
    if (bots.length !== 1) throw Error();
    const target = { botId: bots[0].id };
    const owner = await rpc("telegramOwner", target);
    if (input.op === "key_link") {
      if (!owner) throw Error();
      return owner;
    }
    return owner ? { enrolled: true } : { enrolled: false, ...(await rpc("telegramCode", target)) };
  }
  const installAssistant = async (connect) => {
    let timezone = input.timezone;
    const { bots } = await rpc("list", {});
    if (bots.length > 1) throw Error();
    if (bots.length) {
      const current = await rpc("exportPackage", { botId: bots[0].id });
      if (current.id !== "team-assistant") throw Error();
      if (current.version === assistantVersion) return false;
      if (current.version !== 1) throw Error();
      timezone = current.timezone;
    }
    const result = await rpc("importPackage", {
      package: "team-assistant",
      ...(timezone !== undefined && { timezone }),
      ...(connect &&
        !bots.length && {
          newChat: {
            projectId: await project(sdk),
            execution: {
              providerId: "acp-opencode",
              model: "acp-default",
              reasoningLevel: "medium",
            },
            permissionMode: "accept-edits",
            workplace: "folder",
          },
        }),
    });
    if (result.version !== assistantVersion || result.conflicts.length) throw Error();
    return true;
  };
  if (input.op === "connect") {
    await installAssistant(true);
    if (typeof token !== "string" || !/^\d{5,15}:[A-Za-z0-9_-]{30,64}$/.test(token)) throw Error();
  }
  if (input.op === "change_responsible" || input.op === "connect") {
    const { bots } = await rpc("list", {});
    if (bots.length !== 1) throw Error();
    const botId = bots[0].id;
    const { file, ticket } = await rpc("telegramPrepare", { botId });
    const line = input.op === "connect" ? "TELEGRAM_BOT_TOKEN='" + token + "'\n" : "";
    writeFileSync(file, line + "TELEGRAM_OWNER_PHONE='" + input.phone + "'\n", {
      flag: "wx",
      mode: 0o600,
    });
    try {
      return await rpc(input.op === "connect" ? "telegramProvision" : "telegramReenroll", {
        botId,
        ticket,
      });
    } finally {
      rmSync(file, { force: true });
    }
  }
  if (input.op !== "restore_settings") throw Error();
  const changed = [];
  for (const [pluginId, values] of Object.entries({
    "1ma-auto-updates": { providers: false, plugins: false, otherPlugins: false },
    "provider-acp": { customAgents: JSON.stringify(agents) },
    "1ma-bots": input.settings,
  })) {
    const matches = async () => {
      const saved = await sdk.plugins.getSettings({ pluginId });
      return Object.entries(values).every(([key, v]) => isDeepStrictEqual(saved.values[key], v));
    };
    if (!(await matches())) {
      await sdk.plugins.updateSettings({ pluginId, values });
      if (!(await matches())) throw Error();
      changed.push(pluginId);
    }
  }
  if (await installAssistant(false)) changed.push("template");
  return { changed };
}

function restoreUnits() {
  const changed = [];
  for (const unit of units) {
    const source =
      root +
      (unit === "company.service"
        ? unit
        : "service/cloud/" +
          (unit === "1ma-proxy.service"
            ? "proxy/"
            : unit.startsWith("1ma-health.")
              ? "health/"
              : unit.startsWith("1ma-backup.")
                ? "backup/"
                : "setup/") +
          unit);
    const dest = "/etc/systemd/system/" + unit;
    const desired = readFileSync(source);
    try {
      if (readFileSync(dest).equals(desired)) continue;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
    execFileSync("install", ["-m", "644", source, dest], options);
    changed.push(unit);
  }
  if (changed.length) {
    execFileSync("systemctl", ["daemon-reload"], options);
  }
  for (const timer of ["1ma-health.timer", "1ma-backup.timer"]) {
    if (changed.includes(timer)) execFileSync("systemctl", ["restart", timer], options);
    try {
      execFileSync("systemctl", ["is-enabled", "--quiet", timer], options);
      execFileSync("systemctl", ["is-active", "--quiet", timer], options);
    } catch {
      execFileSync("systemctl", ["enable", "--now", timer], options);
      if (!changed.includes(timer)) changed.push(timer);
    }
  }
  return changed;
}

async function operate(input) {
  switch (input.op) {
    case "status":
      return {
        release: JSON.parse(readFileSync(root + "service/manifest.json", "utf8")).source,
        health: readHealth("/var/lib/1ma-health/status.json"),
      };
    case "diagnostics":
      return diagnostics(input.lines);
    case "backup_now":
      execFileSync("systemctl", ["start", "1ma-backup.service"], { ...options, timeout: 11000000 });
      return { ok: true };
    case "snapshots":
      return {
        snapshots: JSON.parse(
          execFileSync("/opt/1ma-backup/backup", ["snapshots"], { ...options, timeout: 60000 }),
        ),
      };
    case "recover_data":
      try {
        execFileSync(
          "systemd-run",
          [
            "--wait",
            "--quiet",
            "--collect",
            "--unit=1ma-recover",
            "/opt/1ma-backup/backup",
            "recover",
            input.snapshot,
          ],
          { ...options, timeout: 11900000 },
        );
        return { ok: true };
      } catch {
        return { reason: "recovery_failed" };
      }
    case "restart":
      execFileSync("systemctl", ["restart", "company.service"], { ...options, timeout: 270000 });
      return { ok: true };
    case "access":
      execFileSync("systemctl", ["is-active", "--quiet", "company.service"], options);
      return { ok: true };
    default: {
      if (input.op === "change_responsible") {
        // Closing the lease socket invalidates any link issued to the previous owner.
        execFileSync("systemctl", ["stop", "1ma-gate@*.service"], options);
      }
      const changed = input.op === "restore_settings" ? restoreUnits() : [];
      const token =
        input.op === "connect"
          ? JSON.parse(readFileSync("/etc/1ma-proxy.json", "utf8")).bot
          : undefined;
      const result = JSON.parse(
        execFileSync(
          "setpriv",
          [
            "--reuid=cloud-service",
            "--regid=cloud-service",
            "--clear-groups",
            process.execPath,
            import.meta.filename,
            "service",
          ],
          {
            ...options,
            env: { ...options.env, HOME: home, BB_SERVER_URL: url, BB_DATA_DIR: home + "/data" },
            timeout: 45000,
            input: JSON.stringify({ input, token }),
          },
        ),
      );
      if (input.op === "key_link") {
        const { issueKeyLink } = await import("/opt/1ma-model/setup/issue.mjs");
        await issueKeyLink(result.user, result.language);
        return { ok: true };
      }
      if (changed.length) result.changed.push(...changed);
      return result;
    }
  }
}

if (import.meta.main) {
  try {
    const chunks = [];
    let size = 0;
    for await (const part of process.stdin) {
      size += part.length;
      if (size > 10240) throw Error();
      chunks.push(part);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const service = process.argv[2] === "service" && process.getuid() !== 0;
    const input = forced(service ? data.input : data);
    if (size > 1024 && input.op !== "connector_add") throw Error();
    let result;
    if (service) {
      const { BBSdk } = await import("bb-app");
      const agents = JSON.parse(readFileSync(root + "service/cloud/worker/provider.json", "utf8"));
      result = await manage(input, new BBSdk({ baseUrl: url }), agents, data.token);
    } else if (process.getuid() === 0) {
      result = await operate(input);
    } else throw Error();
    process.stdout.write(
      JSON.stringify(service && input.op === "key_link" ? result : receipt(input, result)),
    );
  } catch {
    process.exitCode = 64;
  }
}
