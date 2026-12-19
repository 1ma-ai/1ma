import { telegramText } from "../../strings.js";
import { chatPromptOf, type ChatPrompt, type PromptChoice } from "../chat/prompts.js";
import { escapeTelegramHtml } from "./orca/main/telegram/telegram-format.js";

export { DETAIL_MAX, type PromptChoice, type PromptResolution } from "../chat/prompts.js";

type Language = keyof typeof telegramText;

export type Prompt = { forOwner: boolean } &
  // A message with buttons: the HTML text and one choice per button.
  (
    | { kind: "buttons"; html: string; choices: PromptChoice[] }
    // Too much for buttons: the person is pointed to the task in 1ma.
    | { kind: "in1ma" }
  );

// The Telegram message for a request a task waits on.
export function promptOf(payload: unknown, bot: string, language: Language): Prompt | null {
  const words = telegramText[language];
  const prompt: ChatPrompt | null = chatPromptOf(payload, words);
  if (prompt?.kind !== "buttons") return prompt;
  const { body } = prompt;
  const html =
    body.type === "approval"
      ? [
          escapeTelegramHtml(words.asksPermission(bot)),
          `<b>${escapeTelegramHtml(words.actions[body.action])}</b>`,
          ...(body.detail === "" ? [] : [`<code>${escapeTelegramHtml(body.detail)}</code>`]),
        ].join("\n")
      : escapeTelegramHtml(body.text);
  return { kind: "buttons", forOwner: prompt.forOwner, html, choices: prompt.choices };
}
