import { z } from "zod";

// What an approval may show of the request, and of an option's label.
export const DETAIL_MAX = 600;
const LABEL_MAX = 60;
// More options than this read better in 1ma than as a column of buttons.
const CHOICES_MAX = 10;

// The words of 1ma a request is shown with, in the language of whoever gets it.
export interface PromptWords {
  allow: string;
  allowInTask: string;
  deny: string;
}

// What a button press answers, in the shape bb takes for an interaction.
export type PromptResolution =
  | { decision: "allow_once"; grantedPermissions: null }
  | { decision: "allow_for_session"; grantedPermissions: null }
  | { decision: "deny" }
  | { kind: "user_answer"; answers: Record<string, { selected: string[] }> };

export interface PromptChoice {
  label: string;
  resolution: PromptResolution;
  // How the message reads once this choice was pressed.
  outcome: "allowed" | "allowedInTask" | "denied" | "chosen";
}

export type ApprovalAction = "command" | "file_change" | "plan" | "tool_use";

// What a message with buttons says: an approval of an action, shown whole, or
// the agent's own question.
export type PromptBody =
  | { type: "approval"; action: ApprovalAction; detail: string }
  | { type: "question"; text: string };

// Approvals go to the owner alone; questions to the conversation they came from.
export type ChatPrompt = { forOwner: boolean } &
  // A message with buttons: what it says and one choice per button.
  (
    | { kind: "buttons"; body: PromptBody; choices: PromptChoice[] }
    // Too much for buttons: the person is pointed to the task in 1ma.
    | { kind: "in1ma" }
  );

// A grant of access (bb's permission_grant) is not here: what it grants does not
// fit a short message, so it is answered in 1ma. A command's or file change's
// session grant (Codex network access, write roots) is what bb requires echoed
// with "for the session"; the message does not show it.
const sessionGrant = z.unknown().optional();
const subject = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("command"), command: z.string(), sessionGrant }),
  z.object({
    kind: z.literal("file_change"),
    writeScope: z.string().nullable(),
    sessionGrant,
  }),
  z.object({ kind: z.literal("plan"), plan: z.string() }),
  z.object({
    kind: z.literal("tool_use"),
    tool: z.string(),
    presentation: z.object({
      label: z.object({ pending: z.string() }),
      title: z.string().optional(),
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

const grantOf = (value: z.infer<typeof subject>): unknown =>
  value.kind === "command" || value.kind === "file_change" ? (value.sessionGrant ?? null) : null;

const cut = (value: string, max: number) =>
  value.length > max ? `${value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "")}…` : value;

// What bb's own card shows of a request: for a tool call that is the tool, why
// (or what it does), what it is aimed at (an ACP fetch puts its URL in the
// title) and its detail, one per line.
const detailOf = (value: z.infer<typeof subject>, reason: string | null): string => {
  switch (value.kind) {
    case "command":
      return value.command;
    case "file_change":
      return value.writeScope ?? "";
    case "plan":
      return value.plan;
    case "tool_use":
      return [
        value.tool,
        reason ?? value.presentation.label.pending,
        value.presentation.title ?? "",
        value.presentation.detail ?? "",
      ]
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .join("\n");
  }
};

// The message for a request a task waits on, before a chat renders it.
export function chatPromptOf(payload: unknown, words: PromptWords): ChatPrompt | null {
  const asApproval = approval.safeParse(payload);
  if (asApproval.success) {
    const { subject: what, availableDecisions, reason } = asApproval.data;
    // With no one-time allow, a provider may carry "for the session" out as its
    // own lasting allow (ACP's allow_always), wider than this task; 1ma shows
    // the request as the provider offered it.
    if (
      availableDecisions.includes("allow_for_session") &&
      !availableDecisions.includes("allow_once")
    )
      return { kind: "in1ma", forOwner: true };
    const choices: PromptChoice[] = [];
    if (availableDecisions.includes("allow_once"))
      choices.push({
        label: words.allow,
        outcome: "allowed",
        resolution: { decision: "allow_once", grantedPermissions: null },
      });
    // For the rest of this task's session, as bb's own "Allow for this
    // session"; a request with a session grant keeps it for 1ma, where the
    // grant is shown, so the chat never grants what it did not show.
    if (availableDecisions.includes("allow_for_session") && grantOf(what) === null)
      choices.push({
        label: words.allowInTask,
        outcome: "allowedInTask",
        resolution: { decision: "allow_for_session", grantedPermissions: null },
      });
    if (availableDecisions.includes("deny"))
      choices.push({ label: words.deny, outcome: "denied", resolution: { decision: "deny" } });
    // Allow grants the whole request, so the owner sees all of it or answers in
    // 1ma; a file change of no named scope is the change itself, which 1ma shows.
    const detail = detailOf(what, reason).trim();
    if (choices.length === 0 || detail === "" || detail.length > DETAIL_MAX)
      return { kind: "in1ma", forOwner: true };
    return {
      kind: "buttons",
      forOwner: true,
      body: { type: "approval", action: what.kind, detail },
      choices,
    };
  }
  const asQuestion = question.safeParse(payload);
  if (asQuestion.success) {
    const [only, ...rest] = asQuestion.data.questions;
    const options = only?.options ?? [];
    const labels = options.map((option) => cut(option.label, LABEL_MAX));
    if (
      only === undefined ||
      rest.length > 0 ||
      only.multiSelect ||
      options.length === 0 ||
      options.length > CHOICES_MAX ||
      // Two buttons that read the same would hide which answer is which.
      new Set(labels).size < labels.length
    )
      return { kind: "in1ma", forOwner: false };
    return {
      kind: "buttons",
      forOwner: false,
      body: { type: "question", text: cut(only.prompt.trim(), DETAIL_MAX) },
      choices: options.map((option, index) => ({
        label: labels[index]!,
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
