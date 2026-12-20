import { z } from "zod";
import { agentText, packageText } from "../../strings.js";
import { chatConversationOf } from "../chat/turns.js";
import { botNameSchema } from "../contract.js";
import { BotsError } from "../errors.js";
import { nameOf } from "../outward/card.js";
import type { packages } from "../packages.js";
import { createRoutine, openProposalsOf, PROPOSALS_PER_BOT_MAX } from "../routines/store.js";
import type { BotStore } from "../store.js";
import type { TelegramHost } from "./service.js";
import type { Person, TelegramBot, TelegramStore } from "./store.js";

export interface Company {
  store: BotStore;
  policy: ReturnType<typeof packages>["policy"];
}

export const proposedTask = z.strictObject({
  name: botNameSchema,
  cron: z.string().trim().min(1).max(128),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(2400)
    .refine((value) => !/[\p{Bidi_Control}\p{Cc}\p{Cs}]/u.test(value.replaceAll("\n", ""))),
});

// All messages in a turn must come from the same chat and sender.
// The model never chooses who asked or where the result will go.
export async function telegramSource(
  host: TelegramHost,
  store: TelegramStore,
  threadId: string,
  botId: string,
) {
  const requests = await host.turnRequests(threadId, { ended: false });
  const people = new Map<number, Person>();
  const key = chatConversationOf(requests, host.pluginId, (hash) => {
    const person = store.requesterOfInput(hash, botId);
    if (!person) return null;
    people.set(person.tgId, person);
    return store.conversationOfInput(hash, botId);
  });
  const conversation = key === null ? null : store.conversation(key);
  if (people.size !== 1 || conversation?.botId !== botId || conversation.threadId !== threadId)
    return null;
  return { conversation, requester: [...people.values()][0]! };
}

export function canReply(
  host: Pick<TelegramHost,"allGroupMembers">,
  store: TelegramStore,
  bot: TelegramBot,
  chatId: number,
  requester: number | null,
) {
  if (!bot.owner || bot.state !== "connected") return false;
  if (store.staffHeld() && chatId !== bot.owner.tgId) return false;
  if (requester === null) return chatId === bot.owner.tgId;
  const known = requester === bot.owner.tgId || store.person(bot.botId, requester) !== null;
  if (chatId > 0) return chatId === requester && known;
  return (
    store.group(bot.botId, chatId) !== null && (known || host.allGroupMembers?.(bot.botId) === true)
  );
}

export async function proposeTask(
  host: TelegramHost,
  telegram: TelegramStore,
  threadId: string,
  input: z.infer<typeof proposedTask>,
) {
  const botId = host.requireBot(threadId);
  const source = await telegramSource(host, telegram, threadId, botId);
  const bot = telegram.bot(botId);
  const company = host.company;
  const policy = company?.policy(botId);
  if (
    !company ||
    !policy?.timezone ||
    !policy.toolGrants.includes("bot_propose_task") ||
    !source ||
    !bot?.owner ||
    host.botOfThread(threadId) !== botId ||
    !canReply(host, telegram, bot, source.conversation.chatId, source.requester.tgId)
  )
    throw new BotsError("forbidden", packageText.taskUnavailable);
  const { store } = company;
  const { timezone } = policy;
  const { conversation, requester } = source;
  store.transaction(() => {
    if (openProposalsOf(store, botId) >= PROPOSALS_PER_BOT_MAX)
      throw new BotsError("conflict", agentText.routines.tooManyProposals(PROPOSALS_PER_BOT_MAX));
    const routine = createRoutine(
      store,
      {
        botId,
        name: input.name,
        message: input.instructions,
        trigger: { type: "schedule", cron: input.cron, timezone },
        enabled: false,
        proposedByThreadId: threadId,
      },
      host.now(),
    );
    store.database
      .prepare(`INSERT INTO telegram_schedules
      (owner_id,routine_id,chat_id,conversation_key,requester_id,requester_name)
      VALUES(?,?,?,?,?,?)`)
      .run(
        store.owner,
        routine.id,
        conversation.chatId,
        conversation.key,
        requester.tgId,
        nameOf(requester),
      );
  });
  return JSON.stringify({ pending: true });
}
