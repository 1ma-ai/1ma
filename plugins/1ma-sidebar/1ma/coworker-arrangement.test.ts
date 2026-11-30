import { describe, expect, it } from "vitest";
import type { Arrangement, BotSummary } from "./bots/contract.js";
import {
  MAIN_DROP_ID,
  arrangementOf,
  botDragId,
  coworkerCollisions,
  coworkerGroups,
  dropMove,
  moved,
  sectionDragId,
} from "./coworker-arrangement.js";

const bot = (id: string, sectionId: string | null = null): BotSummary => ({
  id,
  name: id,
  role: "",
  appearance: { shape: "circle", face: "calm", color: "#7c6cf0" },
  capabilities: [],
  hidden: false,
  sectionId,
});

const SECTIONS = [
  { id: "sec_ads", name: "Ads" },
  { id: "sec_dev", name: "Dev" },
];
// a and b in the main list, c and d in Ads, e in Dev.
const BOTS = [bot("a"), bot("c", "sec_ads"), bot("b"), bot("d", "sec_ads"), bot("e", "sec_dev")];
const START = arrangementOf(BOTS, SECTIONS);

const names = (arrangement: Arrangement) =>
  coworkerGroups(arrangement, BOTS, SECTIONS).map(
    (group) => `${group.section?.name ?? "main"}: ${group.bots.map(({ id }) => id).join(" ")}`,
  );

describe("coworker arrangement", () => {
  it("draws the main list first, then the sections in their order", () => {
    expect(names(START)).toEqual(["main: a b", "Ads: c d", "Dev: e"]);
  });

  it("keeps a coworker of a section that is gone in the main list", () => {
    const groups = coworkerGroups(START, BOTS, [SECTIONS[1]!]);
    expect(groups.map((group) => group.bots.map(({ id }) => id))).toEqual([
      ["a", "c", "b", "d"],
      ["e"],
    ]);
  });

  it("puts a coworker before or after another, in that one's section", () => {
    expect(
      names(
        moved(START, {
          kind: "bot",
          botId: "a",
          sectionId: "sec_ads",
          anchor: { id: "d", side: "before" },
        }),
      ),
    ).toEqual(["main: b", "Ads: c a d", "Dev: e"]);
    expect(
      names(
        moved(START, {
          kind: "bot",
          botId: "e",
          sectionId: "sec_ads",
          anchor: { id: "c", side: "after" },
        }),
      ),
    ).toEqual(["main: a b", "Ads: c e d", "Dev: "]);
    expect(
      names(
        moved(START, {
          kind: "bot",
          botId: "a",
          sectionId: null,
          anchor: { id: "b", side: "after" },
        }),
      ),
    ).toEqual(["main: b a", "Ads: c d", "Dev: e"]);
  });

  it("puts a coworker dropped on a section at its end, also in an empty one", () => {
    expect(
      names(moved(START, { kind: "bot", botId: "a", sectionId: "sec_ads", anchor: null })),
    ).toEqual(["main: b", "Ads: c d a", "Dev: e"]);
    const emptied = moved(START, { kind: "bot", botId: "e", sectionId: null, anchor: null });
    expect(names(emptied)).toEqual(["main: a b e", "Ads: c d", "Dev: "]);
    expect(
      names(moved(emptied, { kind: "bot", botId: "c", sectionId: "sec_dev", anchor: null })),
    ).toEqual(["main: a b e", "Ads: d", "Dev: c"]);
  });

  it("moves a section before or after another", () => {
    expect(
      moved(START, {
        kind: "section",
        sectionId: "sec_ads",
        anchor: { id: "sec_dev", side: "after" },
      }).sectionIds,
    ).toEqual(["sec_dev", "sec_ads"]);
    expect(
      moved(START, {
        kind: "section",
        sectionId: "sec_dev",
        anchor: { id: "sec_ads", side: "before" },
      }).sectionIds,
    ).toEqual(["sec_dev", "sec_ads"]);
  });

  it("keeps every coworker exactly once", () => {
    const next = moved(START, {
      kind: "bot",
      botId: "c",
      sectionId: null,
      anchor: { id: "a", side: "before" },
    });
    expect(next.bots.map(({ botId }) => botId).sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(names(next)).toEqual(["main: c a b", "Ads: d", "Dev: e"]);
  });

  describe("a drop", () => {
    const dropped = (active: string, over: string | undefined, below = false) => {
      const move = dropMove(START, active, over, () => below);
      return move === null ? null : names(moved(START, move));
    };

    it("in its own list takes the place of the coworker it is dropped on", () => {
      expect(dropped(botDragId("a"), botDragId("b"))).toEqual(["main: b a", "Ads: c d", "Dev: e"]);
      expect(dropped(botDragId("d"), botDragId("c"), true)).toEqual([
        "main: a b",
        "Ads: d c",
        "Dev: e",
      ]);
    });

    it("on a coworker of another section goes to the side the pointer is on", () => {
      expect(dropped(botDragId("a"), botDragId("c"), false)).toEqual([
        "main: b",
        "Ads: a c d",
        "Dev: e",
      ]);
      expect(dropped(botDragId("a"), botDragId("c"), true)).toEqual([
        "main: b",
        "Ads: c a d",
        "Dev: e",
      ]);
    });

    it("on a section or the main list goes to its end", () => {
      expect(dropped(botDragId("a"), sectionDragId("sec_dev"))).toEqual([
        "main: b",
        "Ads: c d",
        "Dev: e a",
      ]);
      expect(dropped(botDragId("c"), MAIN_DROP_ID)).toEqual(["main: a b c", "Ads: d", "Dev: e"]);
    });

    it("of a section moves it among the sections only", () => {
      const move = dropMove(START, sectionDragId("sec_ads"), sectionDragId("sec_dev"), () => false);
      expect(move === null ? null : moved(START, move).sectionIds).toEqual(["sec_dev", "sec_ads"]);
      expect(dropMove(START, sectionDragId("sec_ads"), botDragId("e"), () => false)).toBeNull();
    });

    it("on itself or nowhere changes nothing", () => {
      expect(dropped(botDragId("a"), botDragId("a"))).toBeNull();
      expect(dropped(botDragId("a"), undefined)).toBeNull();
    });
  });
});

describe("where a dragged coworker lands", () => {
  // The main list holds coworker A; below it an empty section.
  const rect = (top: number, height: number) => ({
    top,
    bottom: top + height,
    left: 0,
    right: 200,
    width: 200,
    height,
  });
  const places = [
    { id: MAIN_DROP_ID, rect: rect(0, 40) },
    { id: botDragId("A"), rect: rect(0, 40) },
    { id: sectionDragId("empty"), rect: rect(44, 28) },
  ];
  const land = (pointer: { x: number; y: number } | null, at: ReturnType<typeof rect>) =>
    coworkerCollisions({
      active: { id: botDragId("A") } as never,
      collisionRect: at,
      droppableRects: new Map(places.map((place) => [place.id, place.rect])),
      droppableContainers: places.map((place) => ({
        id: place.id,
        rect: { current: place.rect },
      })) as never,
      pointerCoordinates: pointer,
    })[0]?.id;

  it("lands on the coworker under the pointer rather than the list around it", () => {
    expect(land({ x: 10, y: 20 }, rect(0, 40))).toBe(botDragId("A"));
  });

  it("moved with the keyboard onto an empty section, lands in that section", () => {
    expect(land(null, rect(44, 28))).toBe(sectionDragId("empty"));
  });

  it("moved with the keyboard with its threads open, lands in the section it reached", () => {
    // A's block with its threads open is 190 high; the arrow puts its top
    // on the first of two empty sections.
    const open = [
      { id: MAIN_DROP_ID, rect: rect(0, 190) },
      { id: botDragId("A"), rect: rect(0, 190) },
      { id: sectionDragId("first"), rect: rect(194, 28) },
      { id: sectionDragId("second"), rect: rect(224, 28) },
    ];
    const hits = coworkerCollisions({
      active: { id: botDragId("A") } as never,
      collisionRect: rect(194, 190),
      droppableRects: new Map(open.map((place) => [place.id, place.rect])),
      droppableContainers: open.map((place) => ({
        id: place.id,
        rect: { current: place.rect },
      })) as never,
      pointerCoordinates: null,
    });
    expect(hits[0]?.id).toBe(sectionDragId("first"));
  });

  const keyboard = (
    at: ReturnType<typeof rect>,
    list: { id: string; rect: ReturnType<typeof rect> }[],
  ) =>
    coworkerCollisions({
      active: { id: botDragId("A") } as never,
      collisionRect: at,
      droppableRects: new Map(list.map((place) => [place.id, place.rect])),
      droppableContainers: list.map((place) => ({
        id: place.id,
        rect: { current: place.rect },
      })) as never,
      pointerCoordinates: null,
    })[0]?.id;

  it("moved down its own list with its threads open, lands on the coworker its bottom reached", () => {
    // In one list bb's arrows put the bottom of the open block on the next
    // coworker's bottom.
    const list = [
      { id: MAIN_DROP_ID, rect: rect(0, 280) },
      { id: botDragId("A"), rect: rect(0, 190) },
      { id: botDragId("B"), rect: rect(194, 40) },
      { id: botDragId("C"), rect: rect(236, 40) },
    ];
    expect(keyboard(rect(44, 190), list)).toBe(botDragId("B"));
  });

  it("moved up onto the first coworker of the main list, lands by that coworker", () => {
    const list = [
      { id: MAIN_DROP_ID, rect: rect(0, 82) },
      { id: botDragId("X"), rect: rect(0, 40) },
      { id: botDragId("A"), rect: rect(42, 40) },
    ];
    expect(keyboard(rect(0, 40), list)).toBe(botDragId("X"));
  });
});
