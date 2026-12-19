import { outwardText, type telegramLanguage } from "../../strings.js";
import { escapeTelegramHtml as escape } from "../telegram/orca/main/telegram/telegram-format.js";
import type { Person } from "../telegram/store.js";
import type { Action } from "./connectors.js";

export type Status = "pending" | "sent" | "declined" | "expired" | "uncertain" | "changed";
export interface Snapshot {
  nonce: string;
  botId: string;
  threadId: string;
  chatId: number;
  requester: { id: number; name: string } | null;
  language: ReturnType<typeof telegramLanguage>;
  timezone: string;
  expires: number;
  revision: string;
  action: Action;
}

export const nameOf = (person: Person) =>
  person.username
    ? `@${person.username}`
    : person.name.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, " ").trim() ||
      String(person.tgId);

export function card(snapshot: Snapshot, status: Status, decider = "") {
  const { action, requester, language } = snapshot;
  const words = outwardText[language];
  const content =
    action.kind === "email"
      ? [
          `${words.from} <code>${escape(action.from)}</code>`,
          `${words.to} <code>${escape(action.to)}</code>`,
          `${words.subject} <code>${escape(action.subject)}</code>`,
        ]
      : [`<code>POST ${escape(action.url)}</code>`];
  const footer = () => {
    if (status === "expired" || status === "changed") return words[status];
    if (status !== "pending") return words[status](decider);
    const time = new Intl.DateTimeFormat(language === "ru" ? "ru-RU" : "en-GB", {
      timeZone: snapshot.timezone,
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      timeZoneName: "short",
    }).format(snapshot.expires);
    return [requester ? words.who(requester.name) : words.only, words.deadline(time)].join("\n");
  };
  return {
    chat_id: snapshot.chatId,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    text: [
      `<b>${words[action.kind]}</b>`,
      escape(requester ? words.request(requester.name) : words.scheduled),
      "",
      ...content,
      `<pre>${escape(action.body)}</pre>`,
      "",
      escape(footer()),
    ].join("\n"),
  };
}
