import { prepare, take } from "./forms.js";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { strings, usage } from "./strings.js";

const company = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const target = z.strictObject({ company });
const phone = z.string().regex(/^\+[1-9]\d{6,14}$/);
const purchase = target.extend({
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
  cents: z.int().positive(),
  phone,
});
const operations = {
  list: z.strictObject({}),
  token_prepare: z.strictObject({}),
  token_add: z.strictObject({ ticket: z.string().regex(/^[a-f0-9]{32}$/) }),
  key_link: target,
  status: target,
  create: purchase,
  delete: target,
  restore: target,
  restart: target,
  diagnostics: target.extend({ lines: z.int().min(1).max(50).optional() }),
  restore_settings: target,
  pause: target,
  resume: target,
  change_responsible: target.extend({ phone }),
  access: target,
};
type Operation = keyof typeof operations;
const names = Object.keys(operations) as Operation[];
const unit = z.enum([
  "company.service",
  "1ma-proxy.service",
  "1ma-gate.socket",
  "1ma-gate@.service",
  "1ma-setup.service",
]);
const count = z.int().nonnegative();
const check = z.object({
  code: z.enum([
    "ok",
    "unavailable",
    "down",
    "restart-loop",
    "restart-failed",
    "stale",
    "stopped",
    "starting",
    "paused",
    "key-refused",
    "exhausted",
    "oom-kill",
    "low",
    "unknown",
  ]),
  ageSeconds: count.optional(),
  count: count.optional(),
  freePercent: count.max(100).optional(),
});
const health = z.object({
  time: count,
  overall: z.enum(["ok", "red"]),
  checks: z.object({
    server: check,
    proxy: check,
    telegram: check,
    key: check,
    budget: check,
    memory: check,
    disk: check,
    backup: check,
  }),
  lastRepair: z.object({ unit, time: count, fixed: z.boolean().nullable() }).nullable(),
});
const row = z.object({
  company,
  size: z.literal("CX33"),
  cents: z.int().positive().optional(),
  state: z.enum([
    "absent",
    "buying",
    "installing",
    "provisioning",
    "active",
    "stopping",
    "off",
    "restoring",
    "removing",
    "deleted",
    "rejected",
    "failed",
  ]),
  removeAt: z.int().positive().optional(),
  vm: z.enum(["unknown", "running", "off", "starting", "stopping"]).optional(),
  release: z
    .string()
    .regex(/^[a-f0-9]{40}$/)
    .optional(),
  health: z.union([health, z.literal("unknown")]).optional(),
  units: z
    .array(
      z.object({
        unit,
        state: z.enum([
          "active",
          "inactive",
          "activating",
          "deactivating",
          "reloading",
          "failed",
          "maintenance",
          "unknown",
        ]),
        restarts: count,
      }),
    )
    .max(5)
    .optional(),
  errors: z
    .array(z.object({ unit, code: z.enum(["emergency", "alert", "critical", "error"]) }))
    .max(50)
    .optional(),
  changed: z
    .array(z.union([unit, z.enum(["1ma-bots", "1ma-auto-updates", "provider-acp", "template"])]))
    .max(9)
    .optional(),
  port: z.int().positive().max(65535).optional(),
  expiresAt: count.optional(),
  ok: z.literal(true).optional(),
  reason: z
    .enum([
      "price_changed",
      "no_token",
      "not_enrolled",
      "link_active",
      "request_conflict",
      "cap",
      "expired",
      "no_release",
      "provider_refused",
      "unavailable",
      "busy",
      "inactive",
    ])
    .optional(),
});

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    url: { type: "string", label: strings.url, default: "" },
    token: {
      type: "string",
      label: strings.token,
      description: strings.description,
      secret: true,
      default: "",
    },
  });
  async function request(op: Operation, input: unknown, signal?: AbortSignal) {
    try {
      const args = operations[op].parse(input);
      if (op === "token_prepare")
        return { text: JSON.stringify(prepare(bb.storage.experimental_directory())), error: false };
      const payload =
        "ticket" in args
          ? { op: "add_token", token: take(bb.storage.experimental_directory(), args.ticket) }
          : { op, ...args };
      const { url, token } = await settings.get();
      if (url !== "http://127.0.0.1:18442" || !token) throw Error();
      const response = await fetch(url + "/v1", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.any([
          ...(signal ? [signal] : []),
          AbortSignal.timeout(op === "restart" || op === "key_link" ? 330000 : 90000),
        ]),
      });
      if (!response.ok || !response.body) throw Error();
      const reader = response.body.getReader();
      const bytes = new Uint8Array(32768);
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (size + value.length > bytes.length) {
          await reader.cancel();
          throw Error();
        }
        bytes.set(value, size);
        size += value.length;
      }
      const data: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
      if (op === "list" || op === "token_add") {
        const pool = z.object({ freeTokens: count });
        const schema = op === "list" ? pool.extend({ companies: row.array().max(500) }) : pool;
        return { text: JSON.stringify(schema.parse(data)), error: false };
      }
      const code = z
        .string()
        .regex(/^pair \d{6}$/)
        .optional();
      const result =
        op === "status"
          ? row
              .extend({
                pairCode: code,
                username: z
                  .string()
                  .regex(/^[A-Za-z0-9_]{5,32}$/)
                  .optional(),
                freeTokens: count.optional(),
              })
              .parse(data)
          : op === "change_responsible"
            ? row.extend({ pairCode: code }).parse(data)
            : row.parse(data);
      if (!("company" in args) || args.company !== result.company) throw Error();
      if (op === "status" && result.vm && result.reason)
        return { text: JSON.stringify(result), error: true };
      return result.reason
        ? { text: strings.reasons[result.reason], error: true }
        : { text: JSON.stringify(result), error: false };
    } catch {
      return { text: strings.unavailable, error: true };
    }
  }
  bb.cli.register({
    name: "cloud",
    summary: strings.summary,
    commands: names.map((name) => ({
      name: name.replaceAll("_", "-"),
      summary: strings.commands[name],
      usage: "1ma cloud " + name.replaceAll("_", "-") + usage[name],
    })),
    async run(argv, ctx) {
      const op = names.find((name) => name.replaceAll("_", "-") === argv[0]);
      if (!op) return { exitCode: 1, stderr: strings.usage };
      const [, company, extra, cents, phone] = argv;
      const length =
        op === "list" || op === "token_prepare"
          ? 1
          : op === "create"
            ? 5
            : op === "change_responsible"
              ? 3
              : 2;
      if (argv.length !== length && !(op === "diagnostics" && argv.length === 3))
        return { exitCode: 1, stderr: strings.usage };
      const args =
        length === 1
          ? {}
          : op === "token_add"
            ? { ticket: company }
            : op === "create"
              ? { company, requestId: extra, cents: Number(cents), phone }
              : op === "change_responsible"
                ? { company, phone: extra }
                : op === "diagnostics" && extra !== undefined
                  ? { company, lines: Number(extra) }
                  : { company };
      if (!operations[op].safeParse(args).success) return { exitCode: 1, stderr: strings.usage };
      const result = await request(op, args, ctx.signal);
      return result.error
        ? { exitCode: 1, stderr: result.text }
        : { exitCode: 0, stdout: result.text + "\n" };
    },
  });
  for (const op of names)
    bb.agents.registerTool({
      name: "cloud_" + op,
      description: strings.commands[op],
      parameters: operations[op],
      async execute(input, ctx) {
        const result = await request(op, input, ctx.signal);
        return { content: [{ type: "text", text: result.text }], isError: result.error };
      },
    });
}
