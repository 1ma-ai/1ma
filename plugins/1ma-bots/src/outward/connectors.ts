import { createTransport } from "nodemailer";
import { z } from "zod";
import { outwardAgentText as text } from "../../strings.js";
import { BotsError } from "../errors.js";
import { parseHandoff } from "../integration-keys.js";
import type { Fetch } from "../telegram/api.js";

export const connectorKind = z.enum(["email", "webhook"]);
type Kind = z.infer<typeof connectorKind>;
export const tools = { email: "bot_propose_email", webhook: "bot_propose_webhook" } as const;
export type ProposalTool = (typeof tools)[Kind];

const address = z.email().max(254);
const printable = (value: string) =>
  !/[\uD800-\uDFFF]/u.test(value) && !/[\p{Bidi_Control}\p{Cc}]/u.test(value.replaceAll("\n", ""));
const body = z.string().min(1).max(2400).refine(printable);
export const email = z.strictObject({
  to: address,
  subject: z
    .string()
    .min(1)
    .max(180)
    .refine((value) => printable(value) && !/[\n\p{Zl}\p{Zp}]/u.test(value)),
  body,
});
export const webhook = z.strictObject({
  body: body.refine((value) => {
    try {
      JSON.parse(value);
      return true;
    } catch {
      return false;
    }
  }),
});

export type Action =
  | ({ kind: "email"; from: string } & z.infer<typeof email>)
  | ({ kind: "webhook"; url: string } & z.infer<typeof webhook>);

const settings = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("email"),
    host: z.hostname(),
    from: address,
    user: z.string().min(1),
    password: z.string().min(1),
  }),
  z.strictObject({
    kind: z.literal("webhook"),
    url: z
      .string()
      .max(512)
      .refine((value) => {
        const url = URL.parse(value);
        return (
          url?.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !/[?#]/u.test(value) &&
          (url.href === value || url.href === value + "/")
        );
      }),
    token: z.string().regex(/^[A-Za-z0-9._~+/-]+=*$/u),
  }),
]);
export type Configuration = z.infer<typeof settings>;

export function configuration(kind: Kind, content: string): Configuration {
  const values = parseHandoff(
    content,
    kind === "email"
      ? ["SMTP_HOST", "SMTP_FROM", "SMTP_USER", "SMTP_PASSWORD"]
      : ["WEBHOOK_URL", "WEBHOOK_TOKEN"],
  );
  if (values.ok) {
    const v = values.values;
    const parsed = settings.safeParse(
      kind === "email"
        ? {
            kind,
            host: v.get("SMTP_HOST"),
            from: v.get("SMTP_FROM"),
            user: v.get("SMTP_USER"),
            password: v.get("SMTP_PASSWORD"),
          }
        : { kind, url: v.get("WEBHOOK_URL"), token: v.get("WEBHOOK_TOKEN") },
    );
    if (parsed.success) return parsed.data;
  }
  throw new BotsError("invalid", text.invalidForm);
}

export async function send(
  action: Action,
  config: Configuration,
  post: Fetch = fetch,
): Promise<void> {
  if (action.kind === "email" && config.kind === "email" && action.from === config.from) {
    const transport = createTransport({
      host: config.host,
      port: 587,
      secure: false,
      requireTLS: true,
      auth: { user: config.user, pass: config.password },
      disableFileAccess: true,
      disableUrlAccess: true,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      logger: false,
      debug: false,
    });
    const result = await transport.sendMail({
      from: action.from,
      to: action.to,
      envelope: { from: action.from, to: [action.to] },
      subject: action.subject,
      text: action.body,
    });
    if (result.accepted.length === 1) return;
  }
  if (action.kind === "webhook" && config.kind === "webhook" && action.url === config.url) {
    const response = await post(config.url, {
      method: "POST",
      body: action.body,
      headers: { "content-type": "application/json", authorization: `Bearer ${config.token}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) return;
  }
  throw new Error();
}
