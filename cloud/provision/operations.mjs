import assert from "node:assert/strict";

export const units = [
  "company.service",
  "1ma-proxy.service",
  "1ma-gate.socket",
  "1ma-setup.service",
  "1ma-gate@.service",
  "1ma-health.service",
  "1ma-health.timer",
  "1ma-backup.timer",
  "1ma-backup.service",
];
export const assistantVersion = 2;
export const managed = ["template", "1ma-bots", "1ma-auto-updates", "provider-acp", ...units];
const count = (n) => Number.isSafeInteger(n) && n >= 0;
const record = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const keys = (obj, ...names) =>
  Object.keys(obj).length === names.length && names.every((name) => Object.hasOwn(obj, name));

export function forced(input) {
  assert(record(input));
  const { op, lines, phone, template, settings } = input;
  if (op === "connector_add") {
    const { kind, content } = input;
    assert(keys(input, "op", "kind", "content") && ["email", "webhook"].includes(kind));
    assert(typeof content === "string" && Buffer.byteLength(content) <= 4096);
    const names = new Set(
      kind === "email"
        ? ["SMTP_HOST", "SMTP_FROM", "SMTP_USER", "SMTP_PASSWORD"]
        : ["WEBHOOK_URL", "WEBHOOK_TOKEN"],
    );
    for (const line of content.replace(/\r?\n$/u, "").split(/\r?\n/u)) {
      const index = line.indexOf("=");
      assert(index > 0 && names.delete(line.slice(0, index)));
    }
    assert(names.size === 0);
    return { op, kind, content };
  }
  if (op === "recover_data") {
    const snapshot = keys(input, "op") ? "latest" : input.snapshot;
    assert(
      (keys(input, "op") || keys(input, "op", "snapshot")) &&
        typeof snapshot === "string" &&
        /^(latest|[0-9a-f]{64})$/.test(snapshot),
    );
    return { op, snapshot };
  }
  if (op === "diagnostics") {
    assert(keys(input, "op", "lines") && count(lines) && lines > 0 && lines <= 50);
    return { op, lines };
  }
  if (op === "change_responsible" || op === "connect") {
    assert(typeof phone === "string" && /^\+[1-9]\d{6,14}$/.test(phone));
    if (op === "connect" && keys(input, "op", "phone", "timezone")) {
      const { timezone } = input;
      assert(typeof timezone === "string" && timezone.length <= 80 && /^[a-z]/i.test(timezone));
      new Intl.DateTimeFormat("en", { timeZone: timezone });
      return { op, phone, timezone };
    }
    assert(keys(input, "op", "phone"));
    return { op, phone };
  }
  if (op === "restore_settings") {
    assert(
      keys(input, "op", "template", "settings") &&
        (template === "v1" || template === "v" + assistantVersion) &&
        record(settings),
    );
    for (const [key, value] of Object.entries(settings)) {
      assert(
        ["autoCompleteHours", "chainLetters", "hourlyLetters"].includes(key) &&
          count(value) &&
          (key === "autoCompleteHours" || value > 0) &&
          value <= 1000,
      );
    }
    return { op, template, settings };
  }
  assert(
    keys(input, "op") &&
      [
        "status",
        "restart",
        "pause",
        "resume",
        "access",
        "enrollment",
        "key_link",
        "backup_now",
        "snapshots",
      ].includes(op),
  );
  return { op };
}

const codes = {
  server: ["ok", "down", "restart-loop", "restart-failed"],
  proxy: ["ok", "down", "restart-loop", "restart-failed"],
  telegram: ["ok", "stopped", "starting", "stale", "paused", "network"],
  key: ["ok", "key-refused"],
  budget: ["ok", "exhausted"],
  memory: ["ok", "oom-kill"],
  disk: ["ok", "low"],
  backup: ["ok", "unknown", "stale"],
};
export function projectHealth(value) {
  try {
    const { time, overall, checks, lastRepair } = value;
    assert(count(time) && ["ok", "red"].includes(overall));
    const result = { time, overall, checks: {}, lastRepair: null };
    for (const [name, allowed] of Object.entries(codes)) {
      const check = checks[name];
      assert(check.code === "unavailable" || allowed.includes(check.code));
      const entry = { code: check.code };
      if (
        name === "telegram" &&
        check.code === "unavailable" &&
        ["timeout", "exit", "json", "row"].includes(check.reason)
      )
        entry.reason = check.reason;
      for (const key of ["count", "ageSeconds", "freePercent"]) {
        if (check[key] !== undefined) {
          assert(count(check[key]) && (key !== "freePercent" || check[key] <= 100));
          entry[key] = check[key];
        }
      }
      result.checks[name] = entry;
    }
    if (lastRepair !== null) {
      const { unit, time: repairedAt, fixed } = lastRepair;
      assert(
        units.slice(0, 2).includes(unit) &&
          count(repairedAt) &&
          [true, false, null].includes(fixed),
      );
      result.lastRepair = { unit, time: repairedAt, fixed };
    }
    return result;
  } catch {
    return "unknown";
  }
}

export const priorities = ["emergency", "alert", "critical", "error"];
export function receipt(input, value) {
  switch (input.op) {
    case "snapshots":
      assert(Array.isArray(value.snapshots) && value.snapshots.length <= 100);
      return {
        snapshots: value.snapshots.map(({ id, time }) => {
          assert(typeof id === "string" && /^[0-9a-f]{64}$/.test(id) && count(time));
          return { id, time };
        }),
      };
    case "recover_data":
      if (value.reason === "recovery_failed") return { reason: "recovery_failed" };
      assert(value.ok === true);
      return { ok: true };
    case "status":
      assert(typeof value.release === "string" && /^[a-f0-9]{40}$/.test(value.release));
      return { release: value.release, health: projectHealth(value.health) };
    case "diagnostics":
      assert(
        Array.isArray(value.units) &&
          value.units.length <= units.length &&
          Array.isArray(value.errors) &&
          value.errors.length <= input.lines,
      );
      return {
        units: value.units.map(({ unit, state, restarts }) => {
          assert(
            units.includes(unit) &&
              [
                "active",
                "inactive",
                "activating",
                "deactivating",
                "reloading",
                "failed",
                "maintenance",
                "unknown",
              ].includes(state) &&
              count(restarts),
          );
          return { unit, state, restarts };
        }),
        errors: value.errors.map(({ unit, code }) => {
          assert(units.includes(unit) && priorities.includes(code));
          return { unit, code };
        }),
      };
    case "restore_settings":
      assert(
        Array.isArray(value.changed) &&
          value.changed.length <= managed.length &&
          value.changed.every((k) => managed.includes(k)),
      );
      return { changed: value.changed };
    case "connect":
      assert(typeof value.username === "string" && /^[A-Za-z0-9_]{5,32}$/.test(value.username));
      return { ...receipt({ op: "change_responsible" }, value), username: value.username };
    case "enrollment":
      if (value.enrolled === true) return { enrolled: true };
      assert(value.enrolled === false);
      return { enrolled: false, ...receipt({ op: "change_responsible" }, value) };
    case "change_responsible":
      assert(typeof value.pairCode === "string" && /^pair \d{6}$/.test(value.pairCode));
      return { pairCode: value.pairCode };
    default:
      assert(value.ok === true);
      return { ok: true };
  }
}
