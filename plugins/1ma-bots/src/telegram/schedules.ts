import { telegramLanguage } from "../../strings.js";
import { ChatLedger } from "../chat/ledger.js";
import type { CardView, PartSends, ScheduleChannel } from "../chat/schedules.js";
import { chatConversationOf, type TurnPick } from "../chat/turns.js";
import { nameOf } from "../outward/card.js";
import type { packages } from "../packages.js";
import type { BotStore } from "../store.js";
import { TelegramApiError, type TelegramApi, type TelegramMessage } from "./api.js";
import { escapeTelegramHtml as escape } from "./orca/main/telegram/telegram-format.js";
import type { TelegramHost } from "./service.js";
import type { Conversation, Person, TelegramBot, TelegramStore } from "./store.js";

export interface Company {
  store: BotStore;
  policy: ReturnType<typeof packages>["policy"];
}

// The turn's one conversation and everyone who wrote in it.
async function readTurn(
  host: TelegramHost,
  store: TelegramStore,
  threadId: string,
  botId: string,
  pick: TurnPick,
) {
  const requests = await host.turnRequests(threadId, pick);
  const people = new Map<number, Person>();
  const hashes: string[] = [];
  const key = chatConversationOf(requests, host.pluginId, (hash) => {
    const person = store.requesterOfInput(hash, botId);
    if (!person) return null;
    people.set(person.tgId, person);
    hashes.push(hash);
    return store.conversationOfInput(hash, botId);
  });
  const conversation = key === null ? null : store.conversation(key);
  if (conversation?.botId !== botId || conversation.threadId !== threadId) return null;
  return { requests, conversation, people: [...people.values()], hashes };
}

// All messages in a turn must come from the same chat and sender.
// The model never chooses who asked or where the result will go.
export async function telegramSource(
  host: TelegramHost,
  store: TelegramStore,
  threadId: string,
  botId: string,
  pick: TurnPick = { ended: false },
) {
  const turn = await readTurn(host, store, threadId, botId, pick);
  if (turn?.people.length !== 1) return null;
  const { requests, conversation, people } = turn;
  return { requests, conversation, requester: people[0]! };
}

export function canReply(
  host: Pick<TelegramHost, "allGroupMembers">,
  store: TelegramStore,
  bot: TelegramBot,
  chatId: number,
  requester: number | null,
) {
  if (!bot.owner || bot.state !== "connected") return false;
  if (requester === null) return chatId === bot.owner.tgId;
  const known = requester === bot.owner.tgId || store.person(bot.botId, requester) !== null;
  if (chatId > 0) return chatId === requester && known;
  return (
    store.group(bot.botId, chatId) !== null && (known || host.allGroupMembers?.(bot.botId) === true)
  );
}

const cardMessage = (view: CardView) => ({
  parse_mode: "HTML",
  link_preview_options: { is_disabled: true },
  text: [
    `<b>${escape(view.title)}</b>`,
    ...view.lines.map(({ text, bold }) => (bold ? `<b>${escape(text)}</b>` : escape(text))),
  ].join("\n"),
  reply_markup: {
    inline_keyboard:
      view.buttons.length === 0
        ? []
        : [
            view.buttons.map(({ text, action, token }) => ({
              text,
              callback_data: `t${action}:${token}`,
            })),
          ],
  },
});

export function telegramSchedules(
  host: TelegramHost,
  store: TelegramStore,
  use: {
    apiOf(bot: TelegramBot): TelegramApi;
    // Where a message that answers nobody's goes: the conversation's topic.
    placed(key: string): Record<string, unknown>;
    deliver(
      bot: TelegramBot,
      conversation: Conversation,
      title: string,
      text: string,
      sends: PartSends,
    ): Promise<void>;
    noteSent(bot: TelegramBot, conversation: Conversation, ids: number[]): void;
    refusal(error: TelegramApiError): Error;
    failedLine(bot: TelegramBot, chatId: number): string;
  },
): ScheduleChannel {
  const ledger = new ChatLedger(host.db);
  const connected = (botId: string) => {
    const bot = store.bot(botId);
    return bot?.owner && bot.state === "connected" ? { ...bot, owner: bot.owner } : null;
  };
  const required = (botId: string) => {
    const bot = connected(botId);
    if (bot === null) throw new Error("The Telegram bot is not connected.");
    return bot;
  };
  const conversationAt = (place: { botId: string; key: string; chatId: string }): Conversation => ({
    botId: place.botId,
    key: place.key,
    chatId: Number(place.chatId),
    threadId: "",
  });

  return {
    name: "telegram",
    async turn(threadId, botId, pick) {
      const turn = await readTurn(host, store, threadId, botId, pick);
      const bot = connected(botId);
      if (turn === null || bot === null || host.botOfThread(threadId) !== botId) return null;
      const { conversation, people, hashes } = turn;
      const [writer] = people;
      return {
        id: hashes.join(),
        place: {
          botId,
          key: conversation.key,
          chatId: String(conversation.chatId),
          threadTs: null,
        },
        ownerChat: conversation.chatId === bot.owner.tgId,
        writer:
          people.length === 1
            ? {
                id: String(writer!.tgId),
                name: nameOf(writer!),
                owner: writer!.tgId === bot.owner.tgId,
              }
            : null,
        ownWords: ledger.allOwnWords(botId, hashes),
      };
    },
    owner(botId) {
      const owner = connected(botId)?.owner;
      return owner === undefined
        ? null
        : { id: String(owner.tgId), language: telegramLanguage(owner.language) };
    },
    canReply(place, requesterId) {
      const bot = connected(place.botId);
      return bot !== null && canReply(host, store, bot, Number(place.chatId), Number(requesterId));
    },
    groupTitle: ({ botId, chatId }) =>
      Number(chatId) < 0 ? store.group(botId, Number(chatId))?.title || chatId : null,
    async post(botId, to, view) {
      const bot = required(botId);
      const chatId = to === "owner" ? bot.owner.tgId : Number(to.chatId);
      try {
        const sent = await use.apiOf(bot).call<TelegramMessage>("sendMessage", {
          chat_id: chatId,
          ...cardMessage(view),
          ...(to !== "owner" && use.placed(to.key)),
        });
        if (!Number.isSafeInteger(sent.message_id))
          throw new Error("Telegram did not say which message it posted.");
        if (to !== "owner") use.noteSent(bot, conversationAt(to), [sent.message_id]);
        return { chatId: String(chatId), messageId: String(sent.message_id) };
      } catch (error) {
        throw error instanceof TelegramApiError ? use.refusal(error) : error;
      }
    },
    async edit(botId, at, view) {
      await use.apiOf(required(botId)).call("editMessageText", {
        chat_id: Number(at.chatId),
        message_id: Number(at.messageId),
        ...cardMessage(view),
      });
    },
    deliver: (place, title, text, sends) =>
      use.deliver(required(place.botId), conversationAt(place), title, text, sends),
    // An answer nobody could read, or a gateway's, may follow a message that went.
    refused: (error) =>
      error instanceof TelegramApiError &&
      error.status !== null &&
      error.status >= 400 &&
      error.status < 500,
    failedLine: (place) => use.failedLine(required(place.botId), Number(place.chatId)),
  };
}
