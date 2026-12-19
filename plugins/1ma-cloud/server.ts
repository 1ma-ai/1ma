import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { strings } from "./strings.js";

const company = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const target = z.strictObject({ company });
const purchase = target.extend({
  requestId: z.string().regex(/^[a-zA-Z0-9_-]{8,64}$/),
  cents: z.int().positive(),
});
const operations = {
  list: z.strictObject({}),
  status: target,
  create: purchase,
  delete: target,
  restore: target,
};
type Operation = keyof typeof operations;
const names = Object.keys(operations) as Operation[];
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
  reason: z
    .enum(["price_changed", "request_conflict", "cap", "expired", "no_release", "provider_refused"])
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
      const { url, token } = await settings.get();
      if (url !== "http://127.0.0.1:18442" || !token) throw Error();
      const response = await fetch(url + "/v1", {
        method: "POST",
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
        body: JSON.stringify({ op, ...args }),
        redirect: "error",
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(60000)]),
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
      if (op === "list")
        return { text: JSON.stringify(row.array().max(500).parse(data)), error: false };
      const result = row.parse(data);
      if (!("company" in args) || args.company !== result.company) throw Error();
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
      name,
      summary: strings.commands[name],
      usage:
        "1ma cloud " +
        name +
        (name === "list" ? "" : " <company>") +
        (name === "create" ? " <request-id> <monthly-cents>" : ""),
    })),
    async run(argv, ctx) {
      const op = names.find((name) => name === argv[0]);
      if (!op || argv.length !== (op === "list" ? 1 : op === "create" ? 4 : 2))
        return { exitCode: 1, stderr: strings.usage };
      const args =
        op === "list"
          ? {}
          : op === "create"
            ? { company: argv[1], requestId: argv[2], cents: Number(argv[3]) }
            : { company: argv[1] };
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
