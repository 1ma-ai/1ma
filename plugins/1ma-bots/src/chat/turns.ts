import { createHash } from "node:crypto";

// How many of a task's turn events are read to find what opened its last turn;
// past that the turn counts as unknown and nothing goes to the chat app.
export const TURN_ROWS_MAX = 500;

export const TURN_EVENT_TYPES = [
  "turn/started",
  "turn/completed",
  "turn/input/accepted",
  "client/turn/requested",
] as const;

type Scope = { kind: "thread" } | { kind: "turn"; turnId: string };
type Input = { type: string; text?: string };

// The fields of bb's thread events this reads; anything else is ignored.
export interface TurnEventRow {
  type: string;
  scope?: Scope | null;
  data: unknown;
}

export interface TurnRequest {
  originPluginId: string | null;
  // Each queued message bb put into the turn, in order.
  groups: Input[][];
}

const turnIdOf = (row: TurnEventRow) => (row.scope?.kind === "turn" ? row.scope.turnId : null);
const field = (data: unknown, name: string): unknown =>
  typeof data === "object" && data !== null ? (data as Record<string, unknown>)[name] : undefined;
const inputsOf = (value: unknown): Input[] | null =>
  Array.isArray(value) && value.every((item) => typeof field(item, "type") === "string")
    ? (value as Input[])
    : null;

// Which turn: the task's last one of its own (not a tool call's), either the
// last that completed (`ended`, so a turn that started after it does not
// count) or the last that started; or one turn by its id; or (`open`) the
// last that started only while it has not completed and no request came
// after it that it did not take, so a newer request still starting (one
// typed in 1ma) never counts as that turn.
export type TurnPick = { ended: boolean } | { turnId: string } | { open: true };

// The requests the provider took into the picked turn, newest events first;
// null when the turn or one of its requests is not found.
export async function turnRequests(
  rows: AsyncIterable<TurnEventRow>,
  pick: TurnPick,
  max = TURN_ROWS_MAX,
): Promise<TurnRequest[] | null> {
  const picked = (turnId: string, row: TurnEventRow, completed: ReadonlySet<string>) =>
    "turnId" in pick
      ? turnId === pick.turnId
      : field(row.data, "parentToolCallId") === undefined &&
        ("open" in pick || !pick.ended || completed.has(turnId));
  const completed = new Set<string>();
  const acceptedIn = new Map<string, string[]>();
  let wanted: Map<string, TurnRequest | null> | null = null;
  let read = 0;
  for await (const row of rows) {
    if (++read > max) return null;
    const turnId = turnIdOf(row);
    if (wanted === null) {
      if (row.type === "turn/completed" && turnId !== null) completed.add(turnId);
      else if (row.type === "turn/input/accepted" && turnId !== null) {
        const requestId = field(row.data, "clientRequestId");
        if (typeof requestId === "string")
          acceptedIn.set(turnId, [requestId, ...(acceptedIn.get(turnId) ?? [])]);
      } else if (row.type === "turn/started" && turnId !== null && picked(turnId, row, completed)) {
        if ("open" in pick && completed.has(turnId)) return null;
        wanted = new Map((acceptedIn.get(turnId) ?? []).map((id) => [id, null]));
      } else if (row.type === "client/turn/requested" && "open" in pick) {
        const requestId = field(row.data, "requestId");
        const taken = [...acceptedIn.values()].some((ids) => ids.includes(requestId as string));
        if (!taken) return null;
      }
      continue;
    }
    if (row.type !== "client/turn/requested") continue;
    const requestId = field(row.data, "requestId");
    if (typeof requestId !== "string" || !wanted.has(requestId) || wanted.get(requestId) !== null)
      continue;
    const input = inputsOf(field(row.data, "input"));
    const groups = field(row.data, "inputGroups");
    const parsedGroups = Array.isArray(groups) ? groups.map(inputsOf) : input ? [input] : [];
    if (parsedGroups.length === 0 || parsedGroups.some((group) => group === null)) return null;
    const origin = field(row.data, "originPluginId");
    wanted.set(requestId, {
      originPluginId: typeof origin === "string" ? origin : null,
      groups: parsedGroups as Input[][],
    });
    if ([...wanted.values()].every((request) => request !== null))
      return [...wanted.values()] as TurnRequest[];
  }
  return null;
}

export const inputHash = (text: string) => createHash("sha256").update(text).digest("hex");

// The files this plugin attaches after a chat message's text (Telegram, Slack).
const ATTACHED = new Set(["localImage", "localFile"]);

// The texts of the turn this plugin sent, by their inputs: a channel that
// recorded one of them as a chat message knows the turn came from its chat,
// even after the conversation lost its link.
export const pluginInputsOf = (requests: readonly TurnRequest[] | null, pluginId: string) =>
  (requests ?? []).flatMap((request) =>
    request.originPluginId === pluginId
      ? request.groups.flatMap(([words]) =>
          words?.type === "text" ? [inputHash(words.text ?? "")] : [],
        )
      : [],
  );

// The one chat conversation every message of the turn came from, or null:
// a turn with anything else in it (a message from 1ma, a letter, a note, a
// message of another conversation) answers nowhere but in 1ma. A message is
// its text and the files that came with it.
export function chatConversationOf(
  requests: readonly TurnRequest[] | null,
  pluginId: string,
  conversationOfInput: (hash: string) => string | null,
): string | null {
  if (requests === null || requests.length === 0) return null;
  let key: string | null = null;
  for (const request of requests) {
    if (request.originPluginId !== pluginId) return null;
    for (const group of request.groups) {
      const [words, ...files] = group;
      if (words?.type !== "text" || files.some((file) => !ATTACHED.has(file.type))) return null;
      const found = conversationOfInput(inputHash(words.text ?? ""));
      if (found === null || (key !== null && found !== key)) return null;
      key = found;
    }
  }
  return key;
}
