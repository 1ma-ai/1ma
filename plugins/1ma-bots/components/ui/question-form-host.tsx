import { useLayoutEffect } from "react";
import {
  experimental_useQuestionFormHost,
  type ExperimentalQuestionFormAction,
  type ExperimentalQuestionFormHost,
  type ExperimentalQuestionShortcut,
} from "@get-bb/plugin-sdk/app";

export type QuestionFormHost = ExperimentalQuestionFormHost & {
  registerPromptAbove?: (prompt: string) => () => void;
  isPlainText?: (text: string) => boolean;
};
export type QuestionShortcut = ExperimentalQuestionShortcut;
export type QuestionFormAction = ExperimentalQuestionFormAction;
export const useQuestionFormHost: () => QuestionFormHost =
  experimental_useQuestionFormHost;

function isCutFrom(shownAbove: string | null, prompt: string): boolean {
  if (shownAbove === null || !shownAbove.endsWith("…")) return false;
  const start = shownAbove.slice(0, -1).trimEnd();
  const whole = prompt.trim();
  return (
    start.length > 0 && whole.length > start.length && whole.startsWith(start)
  );
}

export function usePromptShownAbove(prompt: string | null): boolean {
  const { promptShownAbove, registerPromptAbove } = useQuestionFormHost();
  const oneLine = prompt === null || prompt.includes("\n") ? null : prompt;
  const cutPrompt =
    oneLine !== null && isCutFrom(promptShownAbove, oneLine) ? oneLine : null;
  useLayoutEffect(() => {
    if (cutPrompt === null || !registerPromptAbove) return undefined;
    return registerPromptAbove(cutPrompt);
  }, [cutPrompt, registerPromptAbove]);
  if (cutPrompt !== null) return registerPromptAbove !== undefined;
  return oneLine !== null && oneLine === promptShownAbove;
}
