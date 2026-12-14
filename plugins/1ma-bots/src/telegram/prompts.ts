import { z } from "zod";
import { telegramText } from "../../strings.js";
import { escapeTelegramHtml } from "./orca/main/telegram/telegram-format.js";

// What an approval may show of the request, and of an option's label.
export const DETAIL_MAX = 600;
const LABEL_MAX = 60;
// More options than this read better in 1ma than as a column of buttons.
const CHOICES_MAX = 10;

type Language = keyof typeof telegramText;

interface Granted {
  fileSystem: { read: string[]; write: string[] } | null;
  network: { enabled: boolean | null } | null;
}

// What a button press answers, in the shape bb takes for an interaction.
export type PromptResolution =
  | { decision: "allow_once"; grantedPermissions: Granted | null }
  | { decision: "deny" }
  | { kind: "user_answer"; answers: Record<string, { selected: string[] }> };

export interface PromptChoice {
  label: string;
  resolution: PromptResolution;
  // How the message reads once this choice was pressed.
  outcome: "allowed" | "denied" | "chosen";
}

// Approvals go to the owner alone; questions to the conversation they came from.
export type Prompt = { forOwner: boolean } &
  // A message with buttons: the HTML text and one choice per button.
  (
    | { kind: "buttons"; html: string; choices: PromptChoice[] }
    // Too much for buttons: the person is pointed to the task in 1ma.
    | { kind: "in1ma" }
  );

const permissions = z.object({
  fileSystem: z.object({ read: z.array(z.string()), write: z.array(z.string()) }).nullable(),
  network: z.object({ enabled: z.boolean().nullable() }).nullable(),
});

const subject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("command"), command: z.string() }),
  z.object({ kind: z.literal("file_change"), writeScope: z.string().nullable() }),
  z.object({
    kind: z.literal("permission_grant"),
    permissions,
    toolName: z.string().nullable(),
  }),
  z.object({ kind: z.literal("plan"), plan: z.string() }),
  z.object({
    kind: z.literal("tool_use"),
    presentation: z.object({
      label: z.object({ pending: z.string() }),
      detail: z.string().optional(),
    }),
  }),
]);

const approval = z.object({
  kind: z.literal("approval"),
  availableDecisions: z.array(z.string()),
  reason: z.string().nullable(),
  subject,
});

const question = z.object({
  kind: z.literal("user_question"),
  questions: z.array(
    z.object({
      id: z.string(),
      prompt: z.string(),
      multiSelect: z.boolean(),
      options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
    }),
  ),
});

const cut = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "")}…` : value;

const detailOf = (value: z.infer<typeof subject>): string => {
  switch (value.kind) {
    case "command":
      return value.command;
    case "file_change":
      return value.writeScope ?? "";
    case "permission_grant":
      return [
        value.toolName ?? "",
        ...(value.permissions.fileSystem?.write ?? []),
        ...(value.permissions.fileSystem?.read ?? []),
      ]
        .filter((part) => part !== "")
        .join("\n");
    case "plan":
      return value.plan;
    case "tool_use":
      return [value.presentation.label.pending, value.presentation.detail ?? ""]
        .filter((part) => part !== "")
        .join(": ");
  }
};

// The Telegram message for a request a task waits on.
export function promptOf(payload: unknown, bot: string, language: Language): Prompt | null {
  const words = telegramText[language];
  const asApproval = approval.safeParse(payload);
  if (asApproval.success) {
    const { subject: what, availableDecisions } = asApproval.data;
    const choices: PromptChoice[] = [];
    if (availableDecisions.includes("allow_once"))
      choices.push({
        label: words.allow,
        outcome: "allowed",
        resolution: {
          decision: "allow_once",
          grantedPermissions:
            what.kind === "permission_grant"
              ? {
                  network: what.permissions.network?.enabled === true ? { enabled: true } : null,
                  fileSystem: what.permissions.fileSystem,
                }
              : null,
        },
      });
    if (availableDecisions.includes("deny"))
      choices.push({ label: words.deny, outcome: "denied", resolution: { decision: "deny" } });
    if (choices.length === 0) return { kind: "in1ma", forOwner: true };
    const detail = cut(detailOf(what).trim(), DETAIL_MAX);
    const html = [
      escapeTelegramHtml(words.asksPermission(bot)),
      `<b>${escapeTelegramHtml(words.actions[what.kind])}</b>`,
      ...(detail === "" ? [] : [`<code>${escapeTelegramHtml(detail)}</code>`]),
    ].join("\n");
    return { kind: "buttons", forOwner: true, html, choices };
  }
  const asQuestion = question.safeParse(payload);
  if (asQuestion.success) {
    const [only, ...rest] = asQuestion.data.questions;
    const options = only?.options ?? [];
    if (
      only === undefined ||
      rest.length > 0 ||
      only.multiSelect ||
      options.length === 0 ||
      options.length > CHOICES_MAX
    )
      return { kind: "in1ma", forOwner: false };
    return {
      kind: "buttons",
      forOwner: false,
      html: escapeTelegramHtml(cut(only.prompt.trim(), DETAIL_MAX)),
      choices: options.map((option) => ({
        label: cut(option.label, LABEL_MAX),
        outcome: "chosen",
        resolution: { kind: "user_answer", answers: { [only.id]: { selected: [option.value] } } },
      })),
    };
  }
  // Anything else (a plugin's confirmation, a request for a typed answer) is
  // answered in 1ma; a confirmation is the owner's.
  const kind = z.object({ kind: z.string() }).safeParse(payload);
  if (!kind.success) return null;
  return { kind: "in1ma", forOwner: ["approval", "plugin"].includes(kind.data.kind) };
}
