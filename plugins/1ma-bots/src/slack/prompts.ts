import { slackText } from "../../strings.js";
import type { ChatPrompt, PromptChoice } from "../chat/prompts.js";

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
    text: [asks, action, ...(body.detail === "" ? [] : [body.detail])].join("\n"),
    blocks: [
      rich(
        line(run(`${asks}\n`), run(action, { bold: true })),
        ...(body.detail === ""
          ? []
          : [{ type: "rich_text_preformatted", elements: [run(body.detail)] }]),
      ),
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
