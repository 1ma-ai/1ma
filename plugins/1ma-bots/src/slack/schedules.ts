import { slackLanguage } from "../../strings.js";
import { ChatLedger } from "../chat/ledger.js";
import type { ChatPlace, PartSends, ScheduleChannel } from "../chat/schedules.js";
import type { TurnPick } from "../chat/turns.js";
import { SlackApiError, type SlackApi } from "./client.js";
import { taskMessage } from "./prompts.js";
import type { SlackHost } from "./service.js";
import {
  isDmKey,
  type Conversation,
  type InputRequester,
  type SlackApp,
  type SlackPerson,
  type SlackStore,
} from "./store.js";

type Owned = SlackApp & { owner: NonNullable<SlackApp["owner"]> };

export function slackSchedules(
  host: Pick<SlackHost, "db">,
  store: SlackStore,
  use: {
    api(app: SlackApp): SlackApi;
    // A call with the bot's token: a revoked one stops the app.
    watched<T>(app: SlackApp, work: () => Promise<T>): Promise<T>;
    answering(
      threadId: string,
      pick: TurnPick,
    ): Promise<{ app: SlackApp; conversation: Conversation; inputs: string[] } | null>;
    deliver(
      api: SlackApi,
      place: ChatPlace,
      title: string,
      markdown: string,
      sends: PartSends,
    ): Promise<void>;
    refusal(error: SlackApiError): Error;
    whoOf(person: SlackPerson): string;
    failedLine(app: SlackApp, place: ChatPlace): string;
  },
): ScheduleChannel {
  const ledger = new ChatLedger(host.db);
  const installed = (botId: string): Owned | null => {
    const app = store.app(botId);
    return app?.state === "installed" && app.owner !== null ? { ...app, owner: app.owner } : null;
  };
  const required = (botId: string) => {
    const app = installed(botId);
    if (app === null) throw new Error("The Slack app is not connected.");
    return app;
  };
  const writerOf = (app: Owned, requester: InputRequester | null) => {
    if (requester === null) return null;
    if ("owner" in requester) return { id: app.owner.userId, name: app.owner.name, owner: true };
    const person = store.person(app.botId, requester.userId);
    return person && { id: person.userId, name: use.whoOf(person), owner: false };
  };

  return {
    name: "slack",
    async turn(threadId, botId, pick) {
      const found = await use.answering(threadId, pick);
      const app = installed(botId);
      if (found === null || app === null || found.conversation.botId !== botId) return null;
      const { conversation, inputs } = found;
      const requesters = new Map(
        inputs.map((hash) => {
          const requester = store.requesterOfInput(hash, botId);
          return [JSON.stringify(requester), requester] as const;
        }),
      );
      const [requester = null] = requesters.values();
      const threads = new Set(inputs.map((hash) => store.threadOfInput(hash, botId)));
      const [thread = null] = threads;
      return {
        id: inputs.join(),
        place: {
          botId,
          key: conversation.key,
          chatId: conversation.channel,
          // A direct chat is one conversation; its schedule keeps to the
          // thread there that asked.
          threadTs: conversation.threadTs ?? thread,
        },
        ownerChat:
          conversation.threadTs === null &&
          store.personByChannel(botId, conversation.channel) === null,
        writer: requesters.size === 1 && threads.size === 1 ? writerOf(app, requester) : null,
        ownWords: ledger.allOwnWords(botId, inputs),
      };
    },
    owner(botId) {
      const owner = installed(botId)?.owner;
      return owner === undefined
        ? null
        : { id: owner.userId, language: slackLanguage(owner.language) };
    },
    canReply({ botId, key, chatId }, requesterId) {
      const app = installed(botId);
      // Installed in another workspace since: that conversation is not there.
      if (app === null || !key.startsWith(`${botId}:${app.teamId}:`)) return false;
      const inChannel = !isDmKey(key);
      if (requesterId === app.owner.userId)
        return inChannel || store.personByChannel(botId, chatId) === null;
      return (
        store.person(botId, requesterId) !== null &&
        (inChannel || store.personByChannel(botId, chatId)?.userId === requesterId)
      );
    },
    // Slack shows the channel's current name in place of this.
    groupTitle: ({ key, chatId }) => (isDmKey(key) ? null : `<#${chatId}>`),
    async post(botId, to, view) {
      const app = required(botId);
      try {
        const sent = await use.watched(app, () =>
          use.api(app).call<{ channel?: unknown; ts?: unknown }>("chat.postMessage", {
            channel: to === "owner" ? app.owner.userId : to.chatId,
            ...(to !== "owner" && to.threadTs !== null && { thread_ts: to.threadTs }),
            ...taskMessage(view),
            unfurl_links: false,
            unfurl_media: false,
          }),
        );
        if (typeof sent.channel !== "string" || typeof sent.ts !== "string")
          throw new Error("Slack did not say which message it posted.");
        return { chatId: sent.channel, messageId: sent.ts };
      } catch (error) {
        throw error instanceof SlackApiError ? use.refusal(error) : error;
      }
    },
    async edit(botId, at, view) {
      const app = required(botId);
      await use.watched(app, () =>
        use.api(app).call("chat.update", {
          channel: at.chatId,
          ts: at.messageId,
          ...taskMessage(view),
        }),
      );
    },
    deliver(place, title, text, sends) {
      const app = required(place.botId);
      return use.watched(app, () => use.deliver(use.api(app), place, title, text, sends));
    },
    refused: (error) =>
      error instanceof SlackApiError && (!error.passing || error.code === "ratelimited"),
    failedLine: (place) => use.failedLine(required(place.botId), place),
  };
}
