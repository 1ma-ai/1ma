import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import type { CardLanguage } from "../strings.js";

export type ReadLanguage = () => Promise<CardLanguage>;

export function ownerLanguage(
  events: PluginBbSdk["threads"]["events"],
  threadId: string | null,
  signal: AbortSignal,
): ReadLanguage {
  let language: Promise<CardLanguage> | undefined;
  return () => (language ??= readLanguage(events, threadId, signal).catch(() => "en"));
}

async function readLanguage(
  events: PluginBbSdk["threads"]["events"],
  threadId: string | null,
  signal: AbortSignal,
): Promise<CardLanguage> {
  if (threadId === null) return "en";
  let beforeSeq: string | undefined;
  const pageSize = 50;
  for (;;) {
    const rows = await events.list({
      threadId,
      types: ["client/turn/requested"],
      order: "desc",
      limit: String(pageSize),
      beforeSeq,
      signal,
    });
    const latest = rows.find(
      (row) =>
        row.type === "client/turn/requested" &&
        row.data.initiator === "user" &&
        row.data.retryOfRequestId === undefined,
    );
    if (latest?.type === "client/turn/requested") {
      const text = latest.data.input
        .flatMap((part) =>
          part.type === "text" && part.visibility !== "agent-only" ? [part.text] : [],
        )
        .join(" ");
      const letters = text.match(/\p{L}/gu) ?? [];
      return letters.filter((letter) => /\p{Script=Cyrillic}/u.test(letter)).length * 2 >
        letters.length
        ? "ru"
        : "en";
    }
    const last = rows.at(-1);
    if (last === undefined || rows.length < pageSize) return "en";
    beforeSeq = String(last.seq);
  }
}
