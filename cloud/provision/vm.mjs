import { execFileSync } from "node:child_process";
import {
  rmSync,
  closeSync,
  constants,
  openSync,
  readSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { forced, priorities, projectHealth, receipt, units } from "./operations.mjs";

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
  const components = units.slice(0, 4);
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

export async function manage(input, sdk, agents) {
  const rpc = (method, args) =>
    sdk.plugins.callRpc({
      pluginId: "1ma-bots",
      method: "bots.v2." + method,
      input: args,
      outputSchema: { parse: (value) => value },
    });
  if (input.op === "pause" || input.op === "resume") {
    const paused = input.op === "pause";
    const result = await rpc("setIntake", { paused });
    if (result.paused !== paused) throw Error();
    return { ok: true };
  }
  if (input.op === "change_responsible") {
    const { bots } = await rpc("list", {});
    if (bots.length !== 1) throw Error();
    const botId = bots[0].id;
    const { file, ticket } = await rpc("telegramPrepare", { botId });
    writeFileSync(file, "TELEGRAM_OWNER_PHONE='" + input.phone + "'\n", {
      flag: "wx",
      mode: 0o600,
    });
    try {
      return await rpc("telegramReenroll", { botId, ticket });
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
  const { bots } = await rpc("list", {});
  if (bots.length > 1) throw Error();
  const current = bots.length === 0 ? null : await rpc("exportPackage", { botId: bots[0].id });
  if (current?.id !== "team-assistant" || current.version !== 1) {
    if (current) throw Error();
    const result = await rpc("importPackage", { package: "team-assistant" });
    if (result.version !== 1 || result.conflicts.length) throw Error();
    changed.push("template");
  }
  return { changed };
}

function restoreUnits() {
  const changed = [];
  for (const unit of units) {
    const source =
      root +
      (unit === "company.service"
        ? unit
        : "service/cloud/" + (unit === "1ma-proxy.service" ? "proxy/" : "setup/") + unit);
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
    case "restart":
      execFileSync("systemctl", ["restart", "company.service"], { ...options, timeout: 270000 });
      return { ok: true };
    case "access":
      execFileSync("systemctl", ["is-active", "--quiet", "company.service"], options);
      return { ok: true };
    default: {
      const changed = input.op === "restore_settings" ? restoreUnits() : [];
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
            input: JSON.stringify(input),
          },
        ),
      );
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
      if (size > 1024) throw Error();
      chunks.push(part);
    }
    const input = forced(JSON.parse(Buffer.concat(chunks).toString()));
    let result;
    if (process.argv[2] === "service" && process.getuid() !== 0) {
      const { BBSdk } = await import("bb-app");
      const agents = JSON.parse(readFileSync(root + "service/cloud/worker/provider.json", "utf8"));
      result = await manage(input, new BBSdk({ baseUrl: url }), agents);
    } else if (process.getuid() === 0) {
      result = await operate(input);
    } else throw Error();
    process.stdout.write(JSON.stringify(receipt(input, result)));
  } catch {
    process.exitCode = 64;
  }
}
