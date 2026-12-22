import { randomBytes } from "node:crypto";
import { scheduleInWords } from "../routines/describe.js";
import { validateTrigger } from "../routines/schedule.js";
import { escapeTelegramHtml as escape } from "./orca/main/telegram/telegram-format.js";
import type { TelegramApi, TelegramMessage } from "./api.js";
import { z } from "zod";
import { agentText, packageText, companyText, telegramLanguage } from "../../strings.js";
import { chatConversationOf, type TurnPick } from "../chat/turns.js";
import { botNameSchema } from "../contract.js";
import { BotsError } from "../errors.js";
import { nameOf } from "../outward/card.js";
import type { packages } from "../packages.js";
import {
  createRoutine,
  openProposalsOf,
  PROPOSALS_PER_BOT_MAX,
  type Routine,
  deleteRoutine,
  getRun,
  getRoutine,
  runOfLineage,
  routinesOf,
  updateRoutine,
  setRoutineEnabled,
} from "../routines/store.js";
import type { BotStore } from "../store.js";
import type { TelegramHost } from "./service.js";
import type { Person, TelegramBot, TelegramStore } from "./store.js";

export interface Company {
  store: BotStore;
  policy: ReturnType<typeof packages>["policy"];
}

export const proposedTask = z.strictObject({
  name: botNameSchema.refine((value) => !/[\p{Bidi_Control}\p{Zl}\p{Zp}\p{Cs}]/u.test(value)),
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
  pick: TurnPick = { ended: false },
) {
  const requests = await host.turnRequests(threadId, pick);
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
  return { requests, conversation, requester: [...people.values()][0]! };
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

type Schedule = {
  routine_id: string;
  chat_id: number;
  conversation_key: string;
  requester_id: number;
  requester_name: string;
  pending: string | null;
  active: string | null;
};
type Task = z.infer<typeof proposedTask>;
type Card = {
  token: string;
  messageId: number;
  owner: number;
  revision: string;
  by: number;
  who: string;
  task: Task;
  timezone: string;
};
type State = "propose" | "change" | "on" | "declined" | "stopped";

const unavailable = () => new BotsError("forbidden", packageText.taskUnavailable);
const revision = (routine: Routine) =>
  JSON.stringify([routine.name, routine.enabled, routine.trigger, routine.message]);
const token = () => randomBytes(16).toString("hex");
const scheduleOf = (store: BotStore, id: string) =>
  store.database
    .prepare<[string, string], Schedule>(
      "SELECT * FROM telegram_schedules WHERE owner_id=? AND routine_id=?",
    )
    .get(store.owner, id);

function render(
  bot: TelegramBot,
  telegram: TelegramStore,
  row: Schedule,
  card: Card,
  state: State,
) {
  const language = telegramLanguage(bot.owner?.language);
  const words = companyText[language];
  const { name, cron, instructions } = card.task;
  const when = scheduleInWords({ type: "schedule", cron, timezone: card.timezone }, language)
    .replace(` (${card.timezone})`, "")
    .replace(/^on weekdays/u, "weekdays")
    .replace(/^./u, (c) => c.toUpperCase());
  const destination =
    row.chat_id < 0
      ? words.group(telegram.group(bot.botId, row.chat_id)?.title || String(row.chat_id))
      : row.chat_id === card.owner
        ? null
        : words.destination(row.requester_name);
  const button = (text: string, action: string) => ({
    text,
    callback_data: `t${action}:${card.token}`,
  });
  return {
    chat_id: card.owner,
    parse_mode: "HTML",
    link_preview_options: { is_disabled: true },
    text: [
      `<b>${words[state]}</b>`,
      ...(card.by !== card.owner ? [escape(words.requested(card.who))] : []),
      `<b>${escape(name)}</b>`,
      escape(when),
      ...(destination ? [escape(destination)] : []),
      escape(instructions),
    ].join("\n"),
    reply_markup: {
      inline_keyboard:
        state === "on"
          ? [[button(words.stop, "s")]]
          : state === "propose" || state === "change"
            ? [
                [
                  button(state === "change" ? words.confirm : words.enable, "a"),
                  button(words.decline, "d"),
                ],
              ]
            : [],
    },
  };
}

export function schedules(
  host: TelegramHost,
  telegram: TelegramStore,
  apiOf: (bot: TelegramBot) => TelegramApi,
) {
  function activeNames(botId: string, chatId: number) {
    const store = host.company?.store;
    if (!store) return [];
    return store.database
      .prepare<[string, string, number], { name: string }>(
        `SELECT r.name FROM routines r JOIN telegram_schedules s
         ON s.owner_id = r.owner_id AND s.routine_id = r.id
         WHERE r.owner_id = ? AND r.bot_id = ? AND s.chat_id = ? AND r.enabled = 1
         ORDER BY r.name`,
      )
      .all(store.owner, botId, chatId)
      .map((row) => row.name);
  }

  async function propose(threadId: string, input: Task) {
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
      throw unavailable();
    const { store } = company;
    const { conversation, requester } = source;
    const { timezone } = policy;
    const stop = input.cron === "stop";
    const matches = routinesOf(store, botId)
      .filter((r) => r.name === input.name)
      .flatMap((r) => {
        const row = scheduleOf(store, r.id);
        if (!row || row.chat_id !== conversation.chatId) return [];
        return [{ routine: r, row }];
      });
    if (matches.length > 1) throw unavailable();
    const current = matches[0];
    if (stop && !current?.routine.enabled) throw unavailable();
    if (current && !canReply(host, telegram, bot, current.row.chat_id, current.row.requester_id))
      throw unavailable();
    const trigger = { type: "schedule", cron: input.cron, timezone } as const;
    if (!stop) validateTrigger(trigger, host.now());
    const { routine, row } =
      current ??
      store.transaction(() => {
        if (openProposalsOf(store, botId) >= PROPOSALS_PER_BOT_MAX)
          throw new BotsError(
            "conflict",
            agentText.routines.tooManyProposals(PROPOSALS_PER_BOT_MAX),
          );
        const created = createRoutine(
          store,
          {
            botId,
            name: input.name,
            message: input.instructions,
            trigger,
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
            created.id,
            conversation.chatId,
            conversation.key,
            requester.tgId,
            nameOf(requester),
          );
        return { routine: created, row: scheduleOf(store, created.id)! };
      });
    if (routine.trigger.type !== "schedule") throw unavailable();
    const card: Card = {
      token: token(),
      messageId: 0,
      owner: bot.owner.tgId,
      revision: revision(routine),
      by: requester.tgId,
      who: nameOf(requester),
      task: stop
        ? { name: routine.name, cron: routine.trigger.cron, instructions: routine.message }
        : input,
      timezone: stop ? routine.trigger.timezone : timezone,
    };
    try {
      const payload = render(
        bot,
        telegram,
        row,
        card,
        stop ? "on" : routine.enabled ? "change" : "propose",
      );
      const sent = await apiOf(bot).call<TelegramMessage>("sendMessage", payload);
      if (!Number.isSafeInteger(sent.message_id)) throw unavailable();
      card.messageId = sent.message_id;
      const field = stop ? "active" : "pending";
      store.database
        .prepare(`UPDATE telegram_schedules SET ${field}=? WHERE owner_id=? AND routine_id=?`)
        .run(JSON.stringify(card), store.owner, routine.id);
    } catch (error) {
      if (!current && scheduleOf(store, routine.id)?.pending === null)
        deleteRoutine(store, routine.id);
      throw error;
    }
    return JSON.stringify({ pending: true });
  }

  async function press(bot: TelegramBot, messageId: number, action: string, key: string) {
    const company = host.company;
    if (!company || !bot.owner) return;
    const { store } = company;
    const policy = company.policy(bot.botId);
    const stop = action === "s";
    for (const routine of routinesOf(store, bot.botId)) {
      const row = scheduleOf(store, routine.id);
      if (!row) continue;
      const value = stop ? row.active : row.pending;
      if (!value) continue;
      const card = JSON.parse(value) as Card;
      if (
        card.token !== key ||
        card.messageId !== messageId ||
        card.owner !== bot.owner.tgId ||
        card.revision !== revision(routine)
      )
        continue;
      if (
        action === "a" &&
        (!policy?.toolGrants.includes("bot_propose_task") ||
          policy.timezone !== card.timezone ||
          !canReply(host, telegram, bot, row.chat_id, row.requester_id))
      )
        return;
      const state = stop ? "stopped" : action === "a" ? "on" : "declined";
      store.transaction(() => {
        if (state !== "on") {
          if (stop || routine.proposedByThreadId !== null) deleteRoutine(store, routine.id);
          else
            store.database
              .prepare(
                "UPDATE telegram_schedules SET pending=NULL WHERE owner_id=? AND routine_id=?",
              )
              .run(store.owner, routine.id);
          return;
        }
        updateRoutine(
          store,
          routine.id,
          {
            trigger: { type: "schedule", cron: card.task.cron, timezone: card.timezone },
            message: card.task.instructions,
          },
          host.now(),
        );
        const updated = setRoutineEnabled(store, routine.id, true, host.now());
        card.revision = revision(updated);
        card.token = token();
        store.database
          .prepare(
            "UPDATE telegram_schedules SET pending=NULL,active=? WHERE owner_id=? AND routine_id=?",
          )
          .run(JSON.stringify(card), store.owner, routine.id);
      });
      return apiOf(bot).call<void>("editMessageText", {
        ...render(bot, telegram, row, card, state),
        message_id: messageId,
      });
    }
  }

  // The chat that asked for this scheduled run: undefined when no chat did,
  // null when that chat gets nothing from it now.
  function destination(threadId: string) {
    const store = host.company?.store;
    const id = store && runOfLineage(store, threadId);
    if (!store || !id) return undefined;
    const run = getRun(store, id);
    // Old runs are pruned: who asked is unknown then.
    if (!run) return null;
    if (run.trigger !== "schedule") return undefined;
    const row = scheduleOf(store, run.routineId);
    const routine = getRoutine(store, run.routineId);
    if (routine && !row) return undefined;
    if (
      run.threadId !== threadId ||
      (run.status !== "running" && run.status !== "succeeded") ||
      run.timedOutAt !== null
    )
      return null;
    if (!row || !routine?.enabled || host.botOfThread(threadId) !== routine.botId) return null;
    const bot = telegram.bot(routine.botId);
    if (!bot || !canReply(host, telegram, bot, row.chat_id, row.requester_id)) return null;
    return {
      bot,
      title: routine.name,
      conversation: {
        botId: bot.botId,
        chatId: row.chat_id,
        key: row.conversation_key,
        threadId,
      },
      run,
    };
  }

  function result(threadId: string) {
    const store = host.company?.store;
    const found = destination(threadId);
    if (!store || !found) return null;
    const claimed = store.database
      .prepare(
        "UPDATE routine_runs SET telegram_claimed=1 WHERE owner_id=? AND id=? AND telegram_claimed=0",
      )
      .run(store.owner, found.run.id);
    return claimed.changes ? found : null;
  }
  return { activeNames, propose, press, destination, result };
}
