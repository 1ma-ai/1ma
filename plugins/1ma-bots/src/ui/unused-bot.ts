import { useLayoutEffect, useRef } from "react";
import { useComposer, type ComposerMention } from "@get-bb/plugin-sdk/app";
import { coworkerProvider } from "../coworker-mention.js";

type Composer = ReturnType<typeof useComposer>;

export function isBotMention(mention: ComposerMention) {
  return (
    mention.kind === "plugin" &&
    mention.pluginId === "1ma-bots" &&
    mention.provider === coworkerProvider
  );
}

function dropUnusedBot(field: Composer) {
  const { text, mentions, attachments } = field.draft;
  const [bot] = mentions;
  if (!bot || mentions.length > 1 || attachments.length > 0 || !isBotMention(bot)) return;
  if ((text.slice(0, bot.from) + text.slice(bot.to)).trim()) return;
  field.replace({ text: "", mentions: [] });
}

/**
 * bb keeps one New task draft until it is sent, for every window of the server, so a bot picked
 * there and left without a word would take the next task. Opening the app or a task empties it.
 */
export function ForgetUnusedBot() {
  const composer = useComposer();
  const onTask = composer.scope.kind !== "new-thread";
  // A handle keeps writing to its own draft, so the New task one still works from a task.
  const last = useRef<{ newTask: Composer | null; onTask: boolean }>({
    newTask: null,
    onTask: false,
  });
  useLayoutEffect(() => {
    const { newTask, onTask: wasOnTask } = last.current;
    last.current = { newTask: onTask ? newTask : composer, onTask };
    if (!onTask && !newTask) dropUnusedBot(composer);
    if (onTask && !wasOnTask && newTask) dropUnusedBot(newTask);
  }, [composer, onTask]);
  return null;
}
