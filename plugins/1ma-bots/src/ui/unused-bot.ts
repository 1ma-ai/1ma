import { useLayoutEffect, useRef } from "react";
import { useComposer, type ComposerMention } from "@get-bb/plugin-sdk/app";
import { coworkerProvider } from "../coworker-mention.js";

export function isBotMention(mention: ComposerMention) {
  return (
    mention.kind === "plugin" &&
    mention.pluginId === "1ma-bots" &&
    mention.provider === coworkerProvider
  );
}

/**
 * bb keeps one New task draft until it is sent, so a bot picked there and left without a word
 * would take the next task. Coming from a task or opening the app empties such a draft.
 */
export function ForgetUnusedBot() {
  const composer = useComposer();
  const place = composer.scope.kind;
  const last = useRef<typeof place | null>(null);
  useLayoutEffect(() => {
    if (last.current === place) return;
    last.current = place;
    if (place !== "new-thread") return;
    const { text, mentions, attachments } = composer.draft;
    const [bot] = mentions;
    if (!bot || mentions.length > 1 || attachments.length > 0 || !isBotMention(bot)) return;
    if ((text.slice(0, bot.from) + text.slice(bot.to)).trim()) return;
    composer.replace({ text: "", mentions: [] });
  }, [composer, place]);
  return null;
}
