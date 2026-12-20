import { describe, expect, it } from "vitest";
import {
  inputHash,
  turnRequests,
  chatConversationOf,
  type TurnEventRow,
  type TurnRequest,
} from "./turns.js";

const PLUGIN = "1ma-bots";

type Request = {
  id: string;
  origin?: string;
  texts?: string[];
  groups?: string[][];
};

// A task's history oldest first, as bb records it: the request, then the turn
// that took it.
function history(
  turns: { id: string; requests: Request[]; completed?: boolean; parentToolCallId?: string }[],
) {
  const rows: TurnEventRow[] = [];
  for (const turn of turns) {
    for (const request of turn.requests) {
      const groups = (request.groups ?? [request.texts ?? []]).map((group) =>
        group.map((text) => ({ type: "text", text })),
      );
      rows.push({
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: {
          requestId: request.id,
          input: groups.flat(),
          ...(request.groups !== undefined && { inputGroups: groups }),
          ...(request.origin !== undefined && { originPluginId: request.origin }),
        },
      });
    }
    const scope = { kind: "turn" as const, turnId: turn.id };
    rows.push({
      type: "turn/started",
      scope,
      data: turn.parentToolCallId === undefined ? {} : { parentToolCallId: turn.parentToolCallId },
    });
    for (const request of turn.requests)
      rows.push({ type: "turn/input/accepted", scope, data: { clientRequestId: request.id } });
    if (turn.completed !== false) rows.push({ type: "turn/completed", scope, data: {} });
  }
  return rows;
}

async function* newestFirst(rows: TurnEventRow[]) {
  for (const row of [...rows].reverse()) yield row;
}

const read = (rows: TurnEventRow[], ended = true, max?: number) =>
  turnRequests(newestFirst(rows), { ended }, max);

describe("turnRequests", () => {
  it("returns the requests of the last completed turn", async () => {
    const rows = history([
      { id: "t1", requests: [{ id: "r1", origin: PLUGIN, texts: ["old"] }] },
      {
        id: "t2",
        requests: [
          { id: "r2", origin: PLUGIN, texts: ["a"] },
          { id: "r3", texts: ["b"] },
        ],
      },
    ]);
    expect(await read(rows)).toEqual([
      { originPluginId: PLUGIN, groups: [[{ type: "text", text: "a" }]] },
      { originPluginId: null, groups: [[{ type: "text", text: "b" }]] },
    ]);
  });

  it("skips a turn that started after the one that ended", async () => {
    const rows = history([
      { id: "t1", requests: [{ id: "r1", origin: PLUGIN, texts: ["telegram"] }] },
      { id: "t2", requests: [{ id: "r2", texts: ["from 1ma"] }], completed: false },
    ]);
    expect((await read(rows, true))?.[0]?.originPluginId).toBe(PLUGIN);
    expect((await read(rows, false))?.[0]?.originPluginId).toBe(null);
  });

  it("skips a tool call's turn", async () => {
    const rows = history([
      { id: "t1", requests: [{ id: "r1", origin: PLUGIN, texts: ["telegram"] }] },
      { id: "t2", requests: [{ id: "r2", texts: ["tool"] }], parentToolCallId: "call_1" },
    ]);
    expect((await read(rows))?.[0]?.groups).toEqual([[{ type: "text", text: "telegram" }]]);
  });

  it("keeps a request's queued messages apart", async () => {
    const rows = history([{ id: "t1", requests: [{ id: "r1", groups: [["a"], ["b", "c"]] }] }]);
    expect((await read(rows))?.[0]?.groups.map((group) => group.length)).toEqual([1, 2]);
  });

  it("gives up when a request is missing or the turn is too far back", async () => {
    const rows = history([{ id: "t1", requests: [{ id: "r1", texts: ["a"] }] }]);
    expect(await read(rows.slice(1))).toBeNull();
    const many = history(
      Array.from({ length: 10 }, (_, index) => ({
        id: `t${index}`,
        requests: [{ id: `r${index}`, texts: ["a"] }],
      })),
    );
    expect(await read(many, true, 3)).toBeNull();
    expect(await read(many, true, 4)).not.toBeNull();
  });

  it("gives up when the turn took no request", async () => {
    const rows = history([{ id: "t1", requests: [] }]);
    expect(await read(rows)).toBeNull();
  });

  it("returns the requests of a running turn picked by its id", async () => {
    const rows = history([
      { id: "t1", requests: [{ id: "r1", origin: PLUGIN, texts: ["asks"] }], completed: false },
      { id: "t2", requests: [{ id: "r2", texts: ["typed later"] }], completed: false },
    ]);
    expect(await turnRequests(newestFirst(rows), { turnId: "t1" })).toEqual([
      { originPluginId: PLUGIN, groups: [[{ type: "text", text: "asks" }]] },
    ]);
    expect(await turnRequests(newestFirst(rows), { turnId: "t3" })).toBeNull();
  });

  it("returns an open turn only while it runs and nothing newer waits to start", async () => {
    const open = (rows: TurnEventRow[]) => turnRequests(newestFirst(rows), { open: true });
    const chat = { id: "t1", requests: [{ id: "r1", origin: PLUGIN, texts: ["chat"] }] };
    const running = history([{ ...chat, completed: false }]);
    expect((await open(running))?.[0]?.originPluginId).toBe(PLUGIN);
    const ended = history([chat]);
    expect(await open(ended)).toBeNull();
    // The owner's request from 1ma, sent after the chat turn ended and not started yet.
    const typed: TurnEventRow[] = [
      ...ended,
      {
        type: "client/turn/requested",
        scope: { kind: "thread" },
        data: { requestId: "r9", input: [{ type: "text", text: "from 1ma" }] },
      },
    ];
    expect(await open(typed)).toBeNull();
    expect(await open([...running, typed.at(-1)!])).toBeNull();
    // A tool call's turn running inside the chat turn leaves it the open one.
    const tool = history([
      { ...chat, completed: false },
      { id: "sub", requests: [], parentToolCallId: "call_1", completed: false },
    ]);
    expect((await open(tool))?.[0]?.groups).toEqual([[{ type: "text", text: "chat" }]]);
  });

  it("finds nothing for a tool call's turn picked by its id", async () => {
    const rows = history([
      { id: "t1", requests: [{ id: "r1", origin: PLUGIN, texts: ["a"] }], completed: false },
      { id: "sub", requests: [], parentToolCallId: "call_1", completed: false },
    ]);
    expect(await turnRequests(newestFirst(rows), { turnId: "sub" })).toBeNull();
  });
});

describe("chatConversationOf", () => {
  const conversations = new Map([
    [inputHash("one"), "bot_a:1:dm"],
    [inputHash("one again"), "bot_a:1:dm"],
    [inputHash("two"), "bot_a:2:dm"],
  ]);
  const lookup = (hash: string) => conversations.get(hash) ?? null;
  const request = (origin: string | null, ...groups: string[][]): TurnRequest => ({
    originPluginId: origin,
    groups: groups.map((group) => group.map((text) => ({ type: "text", text }))),
  });

  it("finds the conversation of a turn made only of its messages", () => {
    expect(
      chatConversationOf(
        [request(PLUGIN, ["one"]), request(PLUGIN, ["one again"])],
        PLUGIN,
        lookup,
      ),
    ).toBe("bot_a:1:dm");
  });

  it("takes the files a chat message brought as part of it", () => {
    const withFiles = (...extra: Record<string, unknown>[]): TurnRequest => ({
      originPluginId: PLUGIN,
      groups: [[{ type: "text", text: "one" }, ...extra] as TurnRequest["groups"][number]],
    });
    expect(
      chatConversationOf(
        [withFiles({ type: "localImage", path: "a.jpg" }, { type: "localFile", path: "b.pdf" })],
        PLUGIN,
        lookup,
      ),
    ).toBe("bot_a:1:dm");
    for (const extra of [
      { type: "text", text: "one again" },
      { type: "image", url: "https://example.com/a.png" },
      { type: "skill", name: "x" },
    ])
      expect(chatConversationOf([withFiles(extra)], PLUGIN, lookup), extra.type).toBeNull();
    expect(
      chatConversationOf(
        [{ originPluginId: PLUGIN, groups: [[{ type: "localImage" }]] }],
        PLUGIN,
        lookup,
      ),
    ).toBeNull();
  });

  it("answers nowhere when anything else is in the turn", () => {
    const cases: TurnRequest[][] = [
      [request(null, ["one"])],
      [request("other-plugin", ["one"])],
      [request(PLUGIN, ["one"]), request(null, ["typed in 1ma"])],
      [request(null, ["typed in 1ma"]), request(PLUGIN, ["one"])],
      [request(PLUGIN, ["one"], ["unknown text"])],
      [request(PLUGIN, ["unknown text"], ["one"])],
      [request(PLUGIN, ["one", "one again"])],
      [request(PLUGIN, ["one"]), request(PLUGIN, ["two"])],
      [],
    ];
    for (const requests of cases)
      expect(chatConversationOf(requests, PLUGIN, lookup), JSON.stringify(requests)).toBeNull();
    expect(chatConversationOf(null, PLUGIN, lookup)).toBeNull();
    expect(
      chatConversationOf(
        [{ originPluginId: PLUGIN, groups: [[{ type: "image", text: "one" }]] }],
        PLUGIN,
        lookup,
      ),
    ).toBeNull();
  });
});
