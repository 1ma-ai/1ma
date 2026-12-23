// Reminders and schedules asked for in a chat (Telegram, Slack): who asked and
// where, the card with its buttons, and the result back to that conversation.
// A channel only reads its turns and posts; every decision is made here.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { agentText, companyText, packageText } from "../../strings.js";
import { botNameSchema } from "../contract.js";
import { BotsError } from "../errors.js";
import { HOUR_MS } from "../limits.js";
import type { packages } from "../packages.js";
import { scheduleInWords, type Language } from "../routines/describe.js";
import { fenceQuotedText, inlineUntrusted } from "../routines/orca/quoted-text-fence.js";
import { validateTrigger, type RoutineTrigger } from "../routines/schedule.js";
import {
  createRoutine,
  deleteRoutine,
  getRoutine,
  getRun,
  openProposalsOf,
  PROPOSALS_PER_BOT_MAX,
  type Routine,
  ROUTINES_PER_BOT_MAX,
  routinesOf,
  type RoutineRun,
  runOfLineage,
  setRoutineEnabled,
  updateRoutine,
} from "../routines/store.js";
import type { BotStore } from "../store.js";
import { withoutQuiet } from "./quiet.js";
import type { ChannelName } from "./send-file.js";
import type { TurnPick } from "./turns.js";

// A result the chat app refused is tried again this long after the run ended.
export const POST_WITHIN_MS = HOUR_MS;
const RESULTS_HANDED_MAX = 3;
const RESULT_MAX = 4_000;

const INSTRUCTIONS_MAX = 2_400;

export const proposedTask = z.strictObject({
  name: botNameSchema.refine((value) => !/[\p{Bidi_Control}\p{Zl}\p{Zp}\p{Cs}]/u.test(value)),
  cron: z.string().trim().min(1).max(128),
  instructions: z
    .string()
    .trim()
    .min(1)
    .max(INSTRUCTIONS_MAX)
    .refine((value) => !/[\p{Bidi_Control}\p{Cc}\p{Cs}]/u.test(value.replaceAll("\n", ""))),
});

export interface ChatPlace {
  botId: string;
  // The conversation's key in its channel.
  key: string;
  chatId: string;
  // A Slack thread; null elsewhere.
  threadTs: string | null;
}

export interface ChatWriter {
  id: string;
  name: string;
  owner: boolean;
}

// What the current turn of a task came from.
export interface ChatTurn {
  // The messages it took: a turn with another one is another request.
  id: string;
  place: ChatPlace;
  // The owner's own private chat with the bot.
  ownerChat: boolean;
  // Null when several people wrote it, or it came from several threads of a
  // direct chat: nobody knows which of them asked.
  writer: ChatWriter | null;
  // Every message holds only its writer's words, nothing quoted from others.
  ownWords: boolean;
}

export type CardAction = "a" | "d" | "s";
export interface CardView {
  title: string;
  lines: readonly { text: string; bold?: true }[];
  buttons: readonly { text: string; action: CardAction; token: string }[];
}
export interface CardAt {
  chatId: string;
  messageId: string;
}

// Around each message a result is posted in: `before` throws when nothing more
// may go there, `sent` is called once the message went.
export interface PartSends {
  before(): void;
  sent(): void;
}
export const FREE_SENDS: PartSends = { before: () => {}, sent: () => {} };

export interface ScheduleChannel {
  name: ChannelName;
  // Null when the turn is not one conversation of this channel.
  turn(threadId: string, botId: string, pick: TurnPick): Promise<ChatTurn | null>;
  // The connected bot's owner there.
  owner(botId: string): { id: string; language: Language } | null;
  // Whether what this person asked for may still go there.
  canReply(place: ChatPlace, requesterId: string): boolean;
  // The group's or channel's title; null in a private chat.
  groupTitle(place: ChatPlace): string | null;
  // To the conversation, or to the owner's private chat.
  post(botId: string, to: ChatPlace | "owner", view: CardView): Promise<CardAt>;
  edit(botId: string, at: CardAt, view: CardView): Promise<void>;
  deliver(place: ChatPlace, title: string, text: string, sends: PartSends): Promise<void>;
  // The app said no, so nothing was posted; anything else is unknown.
  refused(error: unknown): boolean;
  // The line for a run that failed, in the conversation's language.
  failedLine(place: ChatPlace): string;
}

export interface ChatSchedulesHost {
  store: BotStore;
  now(): number;
  policy: ReturnType<typeof packages>["policy"];
  // The server's own time zone: a card names only another one.
  timezone: string;
  // Whether a chat message is in the task's current turn, also once its
  // conversation is no longer linked to the task.
  chatTurn(threadId: string): Promise<boolean>;
  // The last answer in a task.
  lastAnswer(threadId: string): Promise<string | null>;
  // Nothing is posted meanwhile.
  paused(): boolean;
  warn(message: string): void;
}

type TimedTrigger = Exclude<RoutineTrigger, { type: "event" }>;
export interface ChatTask {
  name: string;
  trigger: TimedTrigger;
  instructions: string;
}

interface Card extends CardAt {
  token: string;
  owner: string;
  // The routine this card was made for: a changed one needs a new card.
  revision: string;
  by: string;
  who: string;
  task: ChatTask;
  // The owner's own request: their words need no repeating.
  brief?: true;
  // While it is staged: what it was sent as.
  sentAs?: SentAs;
}

interface Row {
  routine_id: string;
  channel: ChannelName;
  bot_id: string;
  conversation_key: string;
  chat_id: string;
  thread_ts: string | null;
  requester_id: string;
  requester_name: string;
  pending: string | null;
  active: string | null;
  staged: string | null;
}

type SentAs = "propose" | "change" | "on";
type CardState = SentAs | "replaced" | "declined" | "stopped";

// Access, the schedule or the pause changed while a result was going out.
class Withdrawn extends Error {}

const movedOn = () => new BotsError("conflict", agentText.routines.chatMovedOn);
const unavailable = () => new BotsError("forbidden", packageText.taskUnavailable);
const revision = (routine: Routine) =>
  JSON.stringify([routine.name, routine.enabled, routine.trigger, routine.message]);
const newToken = () => randomBytes(16).toString("hex");
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const cardOf = (value: string | null) => (value === null ? null : (JSON.parse(value) as Card));
const placeOf = (row: Row): ChatPlace => ({
  botId: row.bot_id,
  key: row.conversation_key,
  chatId: row.chat_id,
  threadTs: row.thread_ts,
});
const samePlace = (a: ChatPlace, b: ChatPlace) =>
  a.botId === b.botId && a.chatId === b.chatId && a.threadTs === b.threadTs;
// A private chat with several threads is still one conversation.
const sameConversation = (a: ChatPlace, b: ChatPlace) => a.key === b.key || samePlace(a, b);
const isTimed = (trigger: RoutineTrigger): trigger is TimedTrigger => trigger.type !== "event";
// A reminder that already ran: it is no longer the one a new request changes.
const isOver = (routine: Routine) =>
  routine.trigger.type === "once" &&
  routine.enabled &&
  routine.pausedReason === null &&
  routine.nextRunAt === null;
// Saved off for the owner and never turned on.
const isRequest = (routine: Routine) => !routine.enabled && routine.proposedByThreadId !== null;

export function chatSchedules(host: ChatSchedulesHost) {
  const { store } = host;
  const db = store.database;
  const channels = new Map<ChannelName, ScheduleChannel>();

  const rowOf = (routineId: string) =>
    db
      .prepare<[string, string], Row>(
        "SELECT * FROM chat_schedules WHERE owner_id = ? AND routine_id = ?",
      )
      .get(store.owner, routineId);

  // A bot's routines with what each chat asked, in one channel or all.
  const scheduled = (botId: string, channel?: ChannelName) =>
    routinesOf(store, botId).flatMap((routine) => {
      const row = rowOf(routine.id);
      return row === undefined || (channel !== undefined && row.channel !== channel)
        ? []
        : [{ routine, row }];
    });

  const setCard = (routineId: string, field: "pending" | "active" | "staged", card: Card | null) =>
    db
      .prepare(`UPDATE chat_schedules SET ${field} = ? WHERE owner_id = ? AND routine_id = ?`)
      .run(card === null ? null : JSON.stringify(card), store.owner, routineId);

  const languageOf = (channel: ScheduleChannel, botId: string) =>
    channel.owner(botId)?.language ?? "en";

  function view(channel: ScheduleChannel, row: Row, card: Card, state: CardState): CardView {
    const language = languageOf(channel, row.bot_id);
    const words = companyText[language];
    const { name, trigger, instructions } = card.task;
    // A package's tasks all run in its company's zone.
    const zone = trigger.timezone ?? "UTC";
    const plain = host.policy(row.bot_id) !== undefined || zone === host.timezone;
    const when = scheduleInWords(trigger, language)
      .replace(plain ? ` (${zone})` : "", "")
      .replace(/^on weekdays/u, "weekdays")
      .replace(/^./u, (c) => c.toUpperCase());
    const place = placeOf(row);
    const title = channel.groupTitle(place);
    const destination =
      title !== null
        ? words.group(title)
        : row.requester_id === card.owner
          ? null
          : words.destination(row.requester_name);
    const asks = state === "propose" || state === "change";
    const button = (text: string, action: CardAction) => ({ text, action, token: card.token });
    return {
      title: words[state === "replaced" ? "on" : state],
      lines: [
        ...(card.by === card.owner ? [] : [{ text: words.requested(card.who) }]),
        { text: name, bold: true as const },
        { text: when },
        ...(destination === null || (card.brief && !asks) ? [] : [{ text: destination }]),
        ...(card.brief ? [] : [{ text: instructions }]),
      ],
      buttons:
        state === "on"
          ? [button(words.stop, "s")]
          : asks
            ? [
                button(state === "change" ? words.confirm : words.enable, "a"),
                button(words.decline, "d"),
              ]
            : [],
    };
  }

  // A card that no longer stands loses its buttons; the routine is what counts.
  const retire = async (row: Row, value: string | null, state: CardState) => {
    const channel = channels.get(row.channel);
    if (value === null || channel === undefined) return;
    const card = JSON.parse(value) as Card;
    try {
      await channel.edit(row.bot_id, card, view(channel, row, card, state));
    } catch (error) {
      host.warn(`A scheduled task's card was not updated: ${messageOf(error)}`);
    }
  };

  const created = (
    turn: ChatTurn & { writer: ChatWriter },
    channel: ScheduleChannel,
    task: ChatTask,
    threadId: string,
  ) => {
    const { botId } = turn.place;
    const routine = createRoutine(
      store,
      {
        botId,
        name: task.name,
        message: task.instructions,
        trigger: task.trigger,
        enabled: false,
        proposedByThreadId: threadId,
      },
      host.now(),
    );
    db.prepare(
      `INSERT INTO chat_schedules (owner_id, routine_id, channel, bot_id, conversation_key,
         chat_id, thread_ts, requester_id, requester_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      store.owner,
      routine.id,
      channel.name,
      botId,
      turn.place.key,
      turn.place.chatId,
      turn.place.threadTs,
      turn.writer.id,
      turn.writer.name,
    );
    return { routine, row: rowOf(routine.id)! };
  };

  const checkProposals = (botId: string) => {
    if (openProposalsOf(store, botId) >= PROPOSALS_PER_BOT_MAX)
      throw new BotsError("conflict", agentText.routines.tooManyProposals(PROPOSALS_PER_BOT_MAX));
  };

  const cardFor = (owner: string, writer: ChatWriter, task: ChatTask, routine: Routine): Card => ({
    token: newToken(),
    chatId: "",
    messageId: "",
    owner,
    revision: revision(routine),
    by: writer.id,
    who: writer.name,
    task,
  });

  // A card that did not come to stand takes its new routine with it; a changed
  // routine, and one a later card is for, stay as they are.
  const unstage = (routineId: string, card: Card) =>
    store.transaction(() => {
      const row = rowOf(routineId);
      if (cardOf(row?.staged ?? null)?.token !== card.token) return;
      setCard(routineId, "staged", null);
      const routine = getRoutine(store, routineId);
      if (routine !== null && isRequest(routine) && row?.pending === null && row.active === null)
        deleteRoutine(store, routineId);
    });

  // A button pressed on a card still on its way waits until it stands.
  const settling = new Map<string, Promise<unknown>>();

  // Posts a card and only then gives it its effect, in one step: a card that a
  // later one, a removed person or a changed routine overtook has none. Returns
  // the cards that stood before.
  const publish = async (
    channel: ScheduleChannel,
    { routine, row }: { routine: Routine; row: Row },
    card: Card,
    state: SentAs,
    to: ChatPlace | "owner",
    effect: (row: Row) => void,
    stands: () => Promise<boolean> = async () => true,
  ): Promise<Row> => {
    setCard(routine.id, "staged", { ...card, sentAs: state });
    const posted = Promise.resolve().then(async () => {
      try {
        Object.assign(card, await channel.post(row.bot_id, to, view(channel, row, card, state)));
        if (!(await stands())) throw movedOn();
        return store.transaction(() => {
          const before = rowOf(routine.id);
          const now = getRoutine(store, routine.id);
          if (
            before === undefined ||
            now === null ||
            cardOf(before.staged)?.token !== card.token ||
            card.revision !== revision(now)
          )
            throw movedOn();
          setCard(routine.id, "staged", null);
          effect(before);
          return before;
        });
      } catch (error) {
        unstage(routine.id, card);
        if (card.messageId !== "")
          await retire(row, JSON.stringify(card), state === "on" ? "stopped" : "declined");
        throw error;
      }
    });
    settling.set(
      card.token,
      posted.catch(() => {}),
    );
    try {
      return await posted;
    } finally {
      settling.delete(card.token);
    }
  };

  const resumedSince = new Map<string, number>();
  // A stop of 1ma while a card went out leaves it without its effect, and
  // nobody knows whether it arrived. The owner is asked in their private chat
  // instead, and a card that did arrive does nothing.
  const resume = async (row: Row) => {
    const staged = cardOf(row.staged);
    const channel = channels.get(row.channel);
    const owner = channel?.owner(row.bot_id);
    if (staged === null || settling.has(staged.token) || !channel || !owner) return;
    const routine = getRoutine(store, row.routine_id);
    if (
      routine === null ||
      staged.owner !== owner.id ||
      staged.revision !== revision(routine) ||
      !channel.canReply(placeOf(row), staged.by)
    )
      return unstage(row.routine_id, staged);
    const { sentAs = "propose", ...asked } = staged;
    const state = !staged.brief ? sentAs : routine.enabled ? "change" : "propose";
    const card: Card = { ...asked, token: newToken() };
    try {
      Object.assign(card, await channel.post(row.bot_id, "owner", view(channel, row, card, state)));
    } catch (error) {
      host.warn(`A scheduled task's card was not posted again: ${messageOf(error)}`);
      const since = resumedSince.get(staged.token) ?? host.now();
      resumedSince.set(staged.token, since);
      // It stays in 1ma as a request there.
      if (host.now() - since >= POST_WITHIN_MS) setCard(routine.id, "staged", null);
      return;
    }
    const before = store.transaction(() => {
      const now = rowOf(routine.id);
      if (now === undefined || cardOf(now.staged)?.token !== staged.token) return null;
      setCard(routine.id, "staged", null);
      setCard(routine.id, state === "on" ? "active" : "pending", card);
      return now;
    });
    if (before === null) await retire(row, JSON.stringify(card), "declined");
    else if (state !== "on") await retire(row, before.pending, "declined");
  };

  // What a routine's runs so far have still to say goes nowhere.
  const closeRuns = (routineId: string) =>
    db
      .prepare(
        `UPDATE routine_runs SET chat_state = 'closed'
         WHERE owner_id = ? AND routine_id = ? AND chat_key IS NOT NULL AND (chat_state = 'to_post'
           OR chat_state IS NULL AND status IN ('queued', 'running'))`,
      )
      .run(store.owner, routineId);

  // The card's version of the routine, on; the caller holds the transaction.
  const turnOn = (row: Row, card: Card) => {
    updateRoutine(
      store,
      row.routine_id,
      { trigger: card.task.trigger, message: card.task.instructions },
      host.now(),
    );
    const routine = setRoutineEnabled(store, row.routine_id, true, host.now());
    card.revision = revision(routine);
    // Someone else's request for a routine whose asker is gone makes it theirs;
    // runs from before are not.
    if (!channels.get(row.channel)?.canReply(placeOf(row), row.requester_id)) {
      closeRuns(row.routine_id);
      db.prepare(
        "UPDATE chat_schedules SET requester_id = ?, requester_name = ? WHERE owner_id = ? AND routine_id = ?",
      ).run(card.by, card.who, store.owner, row.routine_id);
    }
    setCard(row.routine_id, "pending", null);
    setCard(row.routine_id, "active", card);
  };

  const turnOf = async (threadId: string, botId: string) => {
    for (const channel of channels.values()) {
      const turn = await channel.turn(threadId, botId, { ended: false });
      if (turn !== null) return { channel, turn };
    }
    return null;
  };

  // The turn still runs on this person's own words alone.
  const stillTheirs = async (threadId: string, channel: ScheduleChannel, turn: ChatTurn) => {
    const now = await channel.turn(threadId, turn.place.botId, { open: true });
    return (
      now?.writer != null &&
      now.writer.owner &&
      now.ownWords &&
      now.writer.id === turn.writer?.id &&
      now.id === turn.id &&
      now.place.key === turn.place.key &&
      channel.canReply(now.place, now.writer.id)
    );
  };

  // Reminders that already ran make room for a new one, the oldest first.
  const makeRoom = (botId: string) => {
    const all = routinesOf(store, botId);
    if (all.length < ROUTINES_PER_BOT_MAX) return;
    const over = all.find(
      (routine) =>
        isOver(routine) &&
        rowOf(routine.id) !== undefined &&
        db
          .prepare(
            `SELECT 1 FROM routine_runs WHERE owner_id = ? AND routine_id = ?
               AND (status IN ('queued', 'running') OR chat_state = 'to_post') LIMIT 1`,
          )
          .get(store.owner, routine.id) === undefined,
    );
    if (over !== undefined) deleteRoutine(store, over.id);
  };

  // A request made in a chat: on at once when the owner asked in their own
  // words, on a card for the owner otherwise. Null when the turn is no
  // person's chat request; the caller then saves an ordinary proposal.
  async function request(threadId: string, botId: string, task: ChatTask) {
    if (host.policy(botId) !== undefined) return null;
    const found = await turnOf(threadId, botId);
    const writer = found?.turn.writer;
    if (!found || !writer) return null;
    const { channel } = found;
    const turn = { ...found.turn, writer };
    const owner = channel.owner(botId);
    if (owner === null || !channel.canReply(turn.place, writer.id)) return null;
    validateTrigger(task.trigger, host.now());
    // A card shows all of what it asks about.
    const shown = proposedTask.shape;
    if (!shown.name.safeParse(task.name).success)
      throw new BotsError("invalid", agentText.routines.plainName);
    const atOnce = writer.owner && turn.ownWords && (await stillTheirs(threadId, channel, turn));
    if (!atOnce && !shown.instructions.safeParse(task.instructions).success)
      throw new BotsError("invalid", agentText.routines.cardInstructions(INSTRUCTIONS_MAX));
    const same = scheduled(botId, channel.name).filter(
      ({ routine, row }) =>
        routine.name === task.name &&
        samePlace(placeOf(row), turn.place) &&
        isTimed(routine.trigger) &&
        !isOver(routine),
    );
    const current = same.find(({ routine }) => routine.enabled) ?? same[0];
    const target =
      current ??
      store.transaction(() => {
        if (!atOnce) checkProposals(botId);
        makeRoom(botId);
        return created(turn, channel, task, threadId);
      });
    const { routine, row } = target;
    const card = cardFor(owner.id, writer, task, routine);
    if (!atOnce) {
      const state = routine.enabled ? "change" : "propose";
      const before = await publish(channel, target, card, state, "owner", () =>
        setCard(routine.id, "pending", card),
      );
      // The request before it no longer counts.
      await retire(row, before.pending, "declined");
      return { on: false, routine };
    }

    card.brief = true;
    const before = await publish(
      channel,
      target,
      card,
      "on",
      turn.place,
      (now) => turnOn(now, card),
      () => stillTheirs(threadId, channel, turn),
    );
    await retire(row, before.active, "replaced");
    await retire(row, before.pending, "declined");
    return { on: true, routine: getRoutine(store, routine.id) ?? routine };
  }

  // bot_propose_task of a package's bot: every request waits for the
  // responsible person in their private chat.
  async function propose(threadId: string, botId: string, input: z.infer<typeof proposedTask>) {
    const policy = host.policy(botId);
    const channel = channels.get("telegram");
    const turn = await channel?.turn(threadId, botId, { ended: false });
    const owner = channel?.owner(botId);
    if (
      !policy?.timezone ||
      !policy.toolGrants.includes("bot_propose_task") ||
      !channel ||
      !turn?.writer ||
      !owner ||
      !channel.canReply(turn.place, turn.writer.id)
    )
      throw unavailable();
    const { writer } = turn;
    const stop = input.cron === "stop";
    const matches = scheduled(botId, "telegram").filter(
      ({ routine, row }) => routine.name === input.name && samePlace(placeOf(row), turn.place),
    );
    if (matches.length > 1) throw unavailable();
    const current = matches[0];
    if (stop && !current?.routine.enabled) throw unavailable();
    if (current && !channel.canReply(placeOf(current.row), current.row.requester_id))
      throw unavailable();
    const task: ChatTask = {
      name: input.name,
      trigger: { type: "schedule", cron: input.cron, timezone: policy.timezone },
      instructions: input.instructions,
    };
    if (!stop) validateTrigger(task.trigger, host.now());
    const target =
      current ??
      store.transaction(() => {
        checkProposals(botId);
        return created({ ...turn, writer }, channel, task, threadId);
      });
    const { routine } = target;
    if (!isTimed(routine.trigger)) throw unavailable();
    const card = cardFor(
      owner.id,
      writer,
      stop ? { name: routine.name, trigger: routine.trigger, instructions: routine.message } : task,
      routine,
    );
    const state = stop ? "on" : routine.enabled ? "change" : "propose";
    await publish(channel, target, card, state, "owner", () =>
      setCard(routine.id, state === "on" ? "active" : "pending", card),
    );
    return JSON.stringify({ pending: true });
  }

  // The owner pressed a card's button; the channel has checked that it was
  // them. False when that card no longer stands.
  async function press(
    name: ChannelName,
    botId: string,
    at: CardAt,
    action: CardAction,
    token: string,
  ): Promise<boolean> {
    const channel = channels.get(name);
    const owner = channel?.owner(botId);
    if (!channel || !owner) return false;
    await settling.get(token);
    const stop = action === "s";
    for (const { routine, row } of scheduled(botId, name)) {
      const card = cardOf(stop ? row.active : row.pending);
      if (
        card === null ||
        card.token !== token ||
        card.chatId !== at.chatId ||
        card.messageId !== at.messageId ||
        card.owner !== owner.id ||
        card.revision !== revision(routine)
      )
        continue;
      const { trigger } = card.task;
      const late = action === "a" && trigger.type === "once" && trigger.runAt <= host.now();
      if (action === "a" && !late) {
        const policy = host.policy(botId);
        const allowed =
          policy === undefined
            ? channel.canReply(placeOf(row), card.by)
            : policy.toolGrants.includes("bot_propose_task") &&
              policy.timezone === trigger.timezone &&
              channel.canReply(placeOf(row), row.requester_id);
        if (!allowed) return false;
      }
      const state = stop ? "stopped" : action === "a" && !late ? "on" : "declined";
      store.transaction(() => {
        if (state === "on") {
          card.token = newToken();
          turnOn(row, card);
        } else if (stop || isRequest(routine)) deleteRoutine(store, routine.id);
        else setCard(routine.id, "pending", null);
      });
      await retire(row, JSON.stringify(card), state);
      if (state === "on") await retire(row, row.active, "replaced");
      return !late;
    }
    return false;
  }

  // Its own agent turned the routine off: the cards say so.
  async function pausedByAgent(routineId: string) {
    const row = rowOf(routineId);
    if (row === undefined) return;
    for (const field of ["active", "pending", "staged"] as const) setCard(routineId, field, null);
    await retire(row, row.active, "stopped");
    await retire(row, row.pending, "declined");
  }

  // What a chat turn may list and pause: its conversation's routines, all of
  // the bot's in the owner's private chat; the same for a run a chat asked for.
  // Null outside a chat.
  async function visible(threadId: string, botId: string): Promise<ReadonlySet<string> | null> {
    if (host.policy(botId) !== undefined) return null;
    const seen = (name: ChannelName, place: ChatPlace, ownerChat: boolean) =>
      new Set(
        ownerChat
          ? routinesOf(store, botId).map((routine) => routine.id)
          : scheduled(botId, name)
              .filter(({ row }) => sameConversation(placeOf(row), place))
              .map(({ routine }) => routine.id),
      );
    const found = await turnOf(threadId, botId);
    if (found !== null) return seen(found.channel.name, found.turn.place, found.turn.ownerChat);
    if (await host.chatTurn(threadId))
      throw new BotsError("forbidden", agentText.routines.chatUnknown);
    const run = runOf(threadId);
    if (!run || run.chatKey === null || run.status !== "running") return null;
    const row = rowOf(run.routineId);
    const channel = row && channels.get(row.channel);
    if (!row || !channel || run.chatState !== null) return new Set();
    const place = placeOf(row);
    return seen(
      row.channel,
      place,
      channel.groupTitle(place) === null && channel.owner(botId)?.id === row.requester_id,
    );
  }

  const activeNames = (channel: ChannelName, botId: string, chatId: string) =>
    scheduled(botId, channel)
      .filter(({ routine, row }) => routine.enabled && row.chat_id === chatId)
      .map(({ routine }) => routine.name)
      .sort();

  const runOf = (threadId: string) => {
    const runId = runOfLineage(store, threadId);
    return runId === null ? undefined : getRun(store, runId);
  };
  // A package's own tasks answer by its rules, except on schedule.
  const byPackage = (botId: string, trigger: string) =>
    trigger !== "schedule" && host.policy(botId) !== undefined;

  // The chat a run answers: undefined when no chat asked for it, null when
  // that chat gets nothing from this task now.
  function destination(threadId: string) {
    const run = runOf(threadId);
    if (run === undefined) return undefined;
    // Old runs are pruned: who asked is unknown then.
    if (run === null) return null;
    const routine = getRoutine(store, run.routineId);
    if (run.chatKey === null) return routine === null ? null : undefined;
    const botId = store.botOfThread(threadId);
    if (botId !== null && byPackage(botId, run.trigger)) return undefined;
    if (run.threadId !== threadId || run.status !== "running" || run.timedOutAt !== null)
      return null;
    if (run.chatState !== null) return null;
    const row = rowOf(run.routineId);
    if (row === undefined || !routine?.enabled || host.paused()) return null;
    if (botId !== routine.botId) return null;
    if (!channels.get(row.channel)?.canReply(placeOf(row), row.requester_id)) return null;
    return { channel: row.channel, place: placeOf(row) };
  }

  // This run's answer goes to a chat by itself, or nowhere once it was
  // stopped: its task sends none.
  const postsItself = (threadId: string) => {
    const run = runOf(threadId);
    const botId = store.botOfThread(threadId);
    return (
      run != null &&
      run.chatKey !== null &&
      run.status === "running" &&
      botId !== null &&
      host.policy(botId) === undefined
    );
  };

  // What an ended run's task said, for the chat that asked; null when there is
  // no news or no chat.
  async function answer(run: RoutineRun): Promise<string | null> {
    if (run.chatKey === null || run.threadId === null || rowOf(run.routineId) === undefined)
      return null;
    const text = await host.lastAnswer(run.threadId);
    return text === null || text.trim() === "" ? null : withoutQuiet(text);
  }

  interface Waiting extends Row {
    run_id: string;
    trigger: string;
    status: string;
    finished_at: number;
    chat_answer: string | null;
  }
  const mark = (runId: string, state: "to_post" | "closed" | "posted" | "handed") =>
    db
      .prepare("UPDATE routine_runs SET chat_state = ? WHERE owner_id = ? AND id = ?")
      .run(state, store.owner, runId);
  // Kept until the conversation's next message, which takes the latest ones.
  const markPosted = (runId: string, key: string) =>
    store.transaction(() => {
      mark(runId, "posted");
      db.prepare(
        `UPDATE routine_runs SET chat_state = 'handed' WHERE owner_id = ? AND id IN (
           SELECT id FROM routine_runs WHERE owner_id = ? AND chat_state = 'posted' AND chat_key = ?
           ORDER BY finished_at DESC, rowid DESC LIMIT -1 OFFSET ${RESULTS_HANDED_MAX})`,
      ).run(store.owner, store.owner, key);
    });

  // Whether the result may still go, as things are now.
  const stillAsked = (run: Waiting) => {
    const row = rowOf(run.routine_id);
    return (
      row !== undefined &&
      // Someone else's request took the routine over: this run is not theirs.
      row.requester_id === run.requester_id &&
      // Turned off meanwhile; one 1ma paused after failures still says so.
      getRoutine(store, run.routine_id)?.enabled === true &&
      !byPackage(run.bot_id, run.trigger) &&
      channels.get(row.channel)?.canReply(placeOf(row), row.requester_id) === true
    );
  };

  const postOne = async (run: Waiting) => {
    const channel = channels.get(run.channel);
    const routine = getRoutine(store, run.routine_id);
    const place = placeOf(run);
    const succeeded = run.status === "succeeded";
    const text = succeeded ? run.chat_answer : (channel?.failedLine(place) ?? null);
    if (
      channel === undefined ||
      routine === null ||
      text === null ||
      host.now() - run.finished_at >= POST_WITHIN_MS ||
      // A package's failures go to its responsible person instead.
      (!succeeded && host.policy(run.bot_id) !== undefined) ||
      !stillAsked(run)
    ) {
      mark(run.run_id, "closed");
      return;
    }
    // Closed before the first part goes: a crash in between posts nothing twice.
    db.prepare(
      `UPDATE routine_runs SET chat_state = 'closed', chat_answer = ?, chat_title = ?
       WHERE owner_id = ? AND id = ?`,
    ).run(text, routine.name, store.owner, run.run_id);
    let went = false;
    // A package's bot is not told what was posted: nothing waits for its chat.
    const posted = () => {
      if (host.policy(run.bot_id) === undefined) markPosted(run.run_id, run.conversation_key);
    };
    try {
      await channel.deliver(place, routine.name, text, {
        before: () => {
          if (host.paused() || !stillAsked(run)) throw new Withdrawn("it is no longer asked for");
        },
        sent: () => {
          went = true;
        },
      });
      posted();
    } catch (error) {
      // One the pause held waits for its end.
      const again = error instanceof Withdrawn ? host.paused() : channel.refused(error);
      if (went) posted();
      else if (again && stillAsked(run)) mark(run.run_id, "to_post");
      host.warn(`A scheduled task's result was not posted in full: ${messageOf(error)}`);
    }
  };

  let posting = Promise.resolve();
  // Posts what ended runs left to post, one at a time.
  const deliver = (): Promise<void> => {
    posting = posting.then(async () => {
      try {
        if (host.paused()) return;
        const stranded = db
          .prepare<[string], Row>(
            "SELECT * FROM chat_schedules WHERE owner_id = ? AND staged IS NOT NULL",
          )
          .all(store.owner);
        for (const row of stranded)
          try {
            await resume(row);
          } catch (error) {
            host.warn(`A scheduled task's card was not posted again: ${messageOf(error)}`);
          }
        const waiting = db
          .prepare<[string], Waiting>(
            `SELECT s.*, r.id AS run_id, r.trigger, r.status, r.finished_at, r.chat_answer
             FROM routine_runs r JOIN chat_schedules s
               ON s.owner_id = r.owner_id AND s.routine_id = r.routine_id
             WHERE r.owner_id = ? AND r.chat_state = 'to_post' ORDER BY r.finished_at, r.rowid`,
          )
          .all(store.owner);
        for (const run of waiting) {
          if (host.paused()) return;
          try {
            await postOne(run);
          } catch (error) {
            host.warn(`A scheduled task's result was not posted: ${messageOf(error)}`);
          }
        }
      } catch (error) {
        host.warn(`A scheduled task's result was not posted: ${messageOf(error)}`);
      }
    });
    return posting;
  };

  // What was posted in this conversation since its last message: its own task
  // did not see it. `handed` is called once the message reached the task.
  function results(place: Pick<ChatPlace, "botId" | "key">) {
    if (host.policy(place.botId) !== undefined) return null;
    const rows = db
      .prepare<[string, string], { id: string; text: string; name: string }>(
        `SELECT id, chat_answer AS text, chat_title AS name FROM routine_runs
         WHERE owner_id = ? AND chat_state = 'posted' AND chat_key = ?
         ORDER BY finished_at DESC, rowid DESC`,
      )
      .all(store.owner, place.key);
    if (rows.length === 0) return null;
    return {
      text: [
        agentText.chatResults.heading,
        ...rows
          .toReversed()
          .flatMap(({ name, text }) => [
            agentText.chatResults.of(inlineUntrusted(name)),
            fenceQuotedText(
              text.length > RESULT_MAX
                ? `${text.slice(0, RESULT_MAX).replace(/[\uD800-\uDBFF]$/u, "")}…`
                : text,
            ),
          ]),
        agentText.chatResults.end,
      ].join("\n"),
      handed: () =>
        store.transaction(() => {
          for (const { id } of rows) mark(id, "handed");
        }),
    };
  }

  // People and chats that are gone: their routines stop and their requests go.
  // A package's bot answers its group whoever asked, so its tasks stay.
  function forget(
    channel: ChannelName,
    botId: string,
    gone: { requesterId?: string; chatId?: string } = {},
  ) {
    if (host.policy(botId) !== undefined) return;
    store.transaction(() => {
      for (const { routine, row } of scheduled(botId, channel)) {
        const theirs =
          (gone.requesterId === undefined || row.requester_id === gone.requesterId) &&
          (gone.chatId === undefined || row.chat_id === gone.chatId);
        if (theirs && isRequest(routine)) deleteRoutine(store, routine.id);
        else if (theirs) {
          if (routine.enabled) setRoutineEnabled(store, routine.id, false, host.now());
          setCard(routine.id, "pending", null);
          setCard(routine.id, "staged", null);
        } else if (gone.requesterId !== undefined)
          for (const field of ["pending", "staged"] as const)
            if (cardOf(row[field])?.by === gone.requesterId) setCard(routine.id, field, null);
      }
    });
  }

  // Telegram gave the group a new id.
  function moveChat(channel: ChannelName, botId: string, from: string, to: string) {
    const prefix = `${botId}:${from}:`;
    const moved = `${botId}:${to}:`;
    store.transaction(() => {
      db.prepare(
        `UPDATE chat_schedules SET chat_id = ?,
           conversation_key = CASE WHEN substr(conversation_key, 1, length(?)) = ?
             THEN ? || substr(conversation_key, length(?) + 1) ELSE conversation_key END
         WHERE owner_id = ? AND channel = ? AND bot_id = ? AND chat_id = ?`,
      ).run(to, prefix, prefix, moved, prefix, store.owner, channel, botId, from);
      db.prepare(
        `UPDATE routine_runs SET chat_key = ? || substr(chat_key, length(?) + 1)
         WHERE owner_id = ? AND substr(chat_key, 1, length(?)) = ?`,
      ).run(moved, prefix, store.owner, prefix, prefix);
    });
  }

  return {
    timezone: host.timezone,
    use: (channel: ScheduleChannel) => void channels.set(channel.name, channel),
    request,
    propose,
    press,
    pausedByAgent,
    visible,
    activeNames,
    destination,
    postsItself,
    answer,
    deliver,
    results,
    forget,
    moveChat,
    // What a run's task is told besides the routine's message.
    note: (routine: Routine) =>
      rowOf(routine.id) === undefined || host.policy(routine.botId) !== undefined
        ? null
        : agentText.routines.chatRun,
  };
}

export type ChatSchedules = ReturnType<typeof chatSchedules>;
