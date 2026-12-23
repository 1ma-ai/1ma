import { slackText } from "../../strings.js";
import type { ChatPrompt, PromptChoice } from "../chat/prompts.js";
import type { CardView } from "../chat/schedules.js";

type Language = keyof typeof slackText;
type Buttons = Extract<ChatPrompt, { kind: "buttons" }>;

// A request's message: plain text for notifications and its blocks without
// the buttons, which go on only while it is open.
export interface PromptMessage {
  text: string;
  blocks: unknown[];
}

export const PRESS = /^p:([0-9a-f]{16}):(\d{1,2})$/u;

const run = (text: string, style?: { bold: true }) => ({
  type: "text",
  text,
  ...(style !== undefined && { style }),
});
const line = (...elements: unknown[]) => ({ type: "rich_text_section", elements });
// Rich text, so a command or a question is never read as Slack markup.
const rich = (...elements: unknown[]) => ({ type: "rich_text", elements });

export function promptMessage(prompt: Buttons, bot: string, language: Language): PromptMessage {
  const words = slackText[language];
  const { body } = prompt;
  if (body.type === "question") return { text: body.text, blocks: [rich(line(run(body.text)))] };
  const asks = words.asksPermission(bot);
  const action = words.actions[body.action];
  return {
    text: [asks, action, body.detail].join("\n"),
    blocks: [
      rich(line(run(`${asks}\n`), run(action, { bold: true })), {
        type: "rich_text_preformatted",
        elements: [run(body.detail)],
      }),
    ],
  };
}

export function in1maMessage(bot: string, task: string, language: Language): PromptMessage {
  const text = slackText[language].answerIn1ma(bot, task);
  return { text, blocks: [rich(line(run(text)))] };
}

export const promptButtons = (id: string, choices: readonly PromptChoice[]) => ({
  type: "actions",
  block_id: `p:${id}`,
  elements: choices.map((choice, index) => ({
    type: "button",
    action_id: `p:${id}:${index}`,
    value: `${id}:${index}`,
    text: { type: "plain_text", text: choice.label, emoji: true },
    ...(choice.outcome === "allowed" && { style: "primary" }),
    ...(choice.outcome === "denied" && { style: "danger" }),
  })),
});

// A closed request keeps what it said, loses its buttons and says how it ended.
export const closedMessage = (message: PromptMessage, ending: string): PromptMessage => ({
  text: `${message.text}\n\n${ending}`,
  blocks: [...message.blocks, rich(line(run(ending)))],
});

// A person without access asks from the note in their DM; the owner answers
// on the request's own message in theirs.
export const ASK = "a:ask";
export const DECIDE = /^a:(allow|decline):([0-9a-f]{16})$/u;

const button = (actionId: string, label: string, style?: "primary" | "danger") => ({
  type: "button",
  action_id: actionId,
  value: actionId,
  text: { type: "plain_text", text: label, emoji: true },
  ...(style !== undefined && { style }),
});

export function strangerNote(owner: string, language: Language, ask: boolean) {
  const words = slackText[language];
  const text = words.stranger(owner);
  return {
    text,
    blocks: [
      rich(line(run(text))),
      ...(ask
        ? [{ type: "actions", block_id: "a", elements: [button(ASK, words.requestAccess)] }]
        : []),
    ],
  };
}

// The person is a mention of their account: Slack shows their current handle
// and opens the very account Allow would add. Their name is plain text.
export function accessMessage(
  person: { userId: string; name: string; handle: string },
  bot: string,
  language: Language,
): PromptMessage {
  const words = slackText[language];
  const marker = "\u0000";
  const [before = "", after = ""] = words.asksAccess(marker, bot).split(marker);
  return {
    text: words.asksAccess(
      person.handle === "" ? person.name : `${person.name} (@${person.handle})`,
      bot,
    ),
    blocks: [
      rich(
        line(
          run(`${before}${person.name} (`),
          { type: "user", user_id: person.userId },
          run(`)${after}`),
        ),
      ),
    ],
  };
}

export const accessButtons = (id: string, language: Language) => ({
  type: "actions",
  block_id: `a:${id}`,
  elements: [
    button(`a:allow:${id}`, slackText[language].allowAccess, "primary"),
    button(`a:decline:${id}`, slackText[language].declineAccess, "danger"),
  ],
});

// A scheduled task's card: Stop, or the owner's decision on a request.
export const TASK_PRESS = /^t:([ads]):([0-9a-f]{32})$/u;

const CHANNEL = /(<#[CG][A-Z0-9]+>)/u;
const withChannels = (text: string) =>
  text
    .split(CHANNEL)
    .filter((part) => part !== "")
    .map((part) =>
      CHANNEL.test(part) ? { type: "channel", channel_id: part.slice(2, -1) } : run(part),
    );
const escaped = (text: string) =>
  text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");

export function taskMessage({ title, lines, buttons }: CardView): PromptMessage {
  const name = lines.find((each) => each.bold)?.text ?? "";
  return {
    // What a notification shows.
    text: escaped(name === "" ? title : `${title}: ${name}`),
    blocks: [
      rich(
        line(
          run(title, { bold: true }),
          ...lines.flatMap(({ text, bold }) => [
            run("\n"),
            ...(bold ? [run(text, { bold: true })] : withChannels(text)),
          ]),
        ),
      ),
      ...(buttons.length === 0
        ? []
        : [
            {
              type: "actions",
              block_id: `t:${buttons[0]!.token}`,
              elements: buttons.map(({ text, action, token }) =>
                button(`t:${action}:${token}`, text, action === "a" ? "primary" : undefined),
              ),
            },
          ]),
    ],
  };
}

// A scheduled task's name above its result, as plain text.
export const resultTitle = (title: string) => rich(line(run(title, { bold: true })));

// A message as Slack sent it with a press, without its buttons.
export const withoutButtons = (message: unknown): PromptMessage | null => {
  if (typeof message !== "object" || message === null) return null;
  const { text, blocks } = message as { text?: unknown; blocks?: unknown };
  if (typeof text !== "string" || !Array.isArray(blocks)) return null;
  return {
    text,
    blocks: blocks.filter((block) => (block as { type?: unknown } | null)?.type !== "actions"),
  };
};
