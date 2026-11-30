import type { CollisionDetection, UniqueIdentifier } from "@dnd-kit/core";
import { reorderCollisionDetection } from "@/components/ui/use-reorder-dnd";
import type { Arrangement, BotSection, BotSummary } from "./bots/contract.js";

// The coworkers as the block draws them: the main list without a header
// first, then each section in its order. A section that no longer exists
// leaves its coworkers in the main list.
export interface CoworkerGroup {
  section: BotSection | null;
  bots: BotSummary[];
}

export function arrangementOf(
  bots: readonly BotSummary[],
  sections: readonly BotSection[],
): Arrangement {
  return {
    sectionIds: sections.map((section) => section.id),
    bots: bots.map((bot) => ({ botId: bot.id, sectionId: bot.sectionId ?? null })),
  };
}

export function coworkerGroups(
  arrangement: Arrangement,
  bots: readonly BotSummary[],
  sections: readonly BotSection[],
): CoworkerGroup[] {
  const sectionById = new Map(sections.map((section) => [section.id, section]));
  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const groups = new Map<string | null, CoworkerGroup>([[null, { section: null, bots: [] }]]);
  for (const id of arrangement.sectionIds) {
    const section = sectionById.get(id);
    if (section !== undefined) groups.set(id, { section, bots: [] });
  }
  for (const { botId, sectionId } of arrangement.bots) {
    const bot = botById.get(botId);
    if (bot === undefined) continue;
    (groups.get(sectionId) ?? groups.get(null)!).bots.push(bot);
  }
  return [...groups.values()];
}

export function sameArrangement(left: Arrangement, right: Arrangement): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// Where a dragged coworker or section goes: next to another one, or at the
// end. A section shows its coworkers in their order in the whole list, so a
// coworker put last in the list is last in its section (null is the main list).
export interface Anchor {
  id: string;
  side: "before" | "after";
}

export type CoworkerMove =
  | { kind: "bot"; botId: string; sectionId: string | null; anchor: Anchor | null }
  | { kind: "section"; sectionId: string; anchor: Anchor | null };

function placed<T>(items: readonly T[], item: T, index: number): T[] {
  return [...items.slice(0, index), item, ...items.slice(index)];
}

// The index next to the anchor, or -1 when the anchor is not there.
function indexAt(ids: readonly string[], anchor: Anchor | null): number {
  const at = anchor === null ? -1 : ids.indexOf(anchor.id);
  return at === -1 || anchor === null ? -1 : anchor.side === "after" ? at + 1 : at;
}

export function moved(arrangement: Arrangement, move: CoworkerMove): Arrangement {
  if (move.kind === "section") {
    const rest = arrangement.sectionIds.filter((id) => id !== move.sectionId);
    const at = indexAt(rest, move.anchor);
    return {
      ...arrangement,
      sectionIds: placed(rest, move.sectionId, at === -1 ? rest.length : at),
    };
  }
  const rest = arrangement.bots.filter((bot) => bot.botId !== move.botId);
  const at = indexAt(
    rest.map((bot) => bot.botId),
    move.anchor,
  );
  return {
    ...arrangement,
    bots: placed(
      rest,
      { botId: move.botId, sectionId: move.sectionId },
      at === -1 ? rest.length : at,
    ),
  };
}

const BOT = "1ma-coworker:";
const SECTION = "1ma-coworker-section:";
export const MAIN_DROP_ID = "1ma-coworker-main";
export const botDragId = (botId: string) => BOT + botId;
export const sectionDragId = (sectionId: string) => SECTION + sectionId;

export type DragItem = { kind: "bot" | "section"; id: string } | { kind: "main" };

export function parseDragId(id: UniqueIdentifier | undefined): DragItem | null {
  const text = String(id);
  if (text === MAIN_DROP_ID) return { kind: "main" };
  if (text.startsWith(BOT)) return { kind: "bot", id: text.slice(BOT.length) };
  if (text.startsWith(SECTION)) return { kind: "section", id: text.slice(SECTION.length) };
  return null;
}

// What a drop of one item on another means. Within its own list an item
// takes the place of the one it is dropped on, as the list showed while
// dragging; dropped on a coworker of another section it goes to the side of
// that coworker the pointer is on (below).
export function dropMove(
  shown: Arrangement,
  active: UniqueIdentifier,
  over: UniqueIdentifier | undefined,
  below: () => boolean,
): CoworkerMove | null {
  const from = parseDragId(active);
  const to = parseDragId(over);
  if (from === null || to === null || from.kind === "main") return null;
  if (from.kind === "section") {
    if (to.kind !== "section" || to.id === from.id) return null;
    const ids = shown.sectionIds;
    const side = ids.indexOf(from.id) < ids.indexOf(to.id) ? "after" : "before";
    return { kind: "section", sectionId: from.id, anchor: { id: to.id, side } };
  }
  if (to.kind !== "bot") {
    return {
      kind: "bot",
      botId: from.id,
      sectionId: to.kind === "main" ? null : to.id,
      anchor: null,
    };
  }
  if (to.id === from.id) return null;
  const order = shown.bots.map((bot) => bot.botId);
  const sectionOf = (botId: string) => shown.bots[order.indexOf(botId)]?.sectionId ?? null;
  const sectionId = sectionOf(to.id);
  const after =
    sectionOf(from.id) === sectionId ? order.indexOf(from.id) < order.indexOf(to.id) : below();
  return {
    kind: "bot",
    botId: from.id,
    sectionId,
    anchor: { id: to.id, side: after ? "after" : "before" },
  };
}

const KIND_ORDER = ["bot", "section", "main"];

// From the keyboard bb's sortable arrows move the dragged block so that its
// top, or onto a later row of its own list its bottom, meets the next place.
// That place is the target, however tall the block is with its threads open.
const keyboardHits: CollisionDetection = ({ collisionRect, droppableRects, droppableContainers }) =>
  droppableContainers
    .flatMap((container) => {
      const rect = droppableRects.get(container.id);
      if (rect === undefined) return [];
      const value = Math.min(
        Math.abs(rect.top - collisionRect.top),
        Math.abs(rect.bottom - collisionRect.bottom),
      );
      return [{ id: container.id, data: { droppableContainer: container, value } }];
    })
    .sort(
      (a, b) =>
        a.data.value - b.data.value ||
        KIND_ORDER.indexOf(parseDragId(a.id)?.kind ?? "") -
          KIND_ORDER.indexOf(parseDragId(b.id)?.kind ?? ""),
    );

// A section is dropped among sections. A coworker lands next to the coworker
// under the pointer, else at the end of the section or main list it is over.
export const coworkerCollisions: CollisionDetection = (args) => {
  const dragged = parseDragId(args.active.id)?.kind;
  const kinds = dragged === "section" ? ["section"] : KIND_ORDER;
  const places = {
    ...args,
    droppableContainers: args.droppableContainers.filter((container) =>
      kinds.includes(parseDragId(container.id)?.kind ?? ""),
    ),
  };
  if (args.pointerCoordinates === null) return keyboardHits(places);
  const hits = reorderCollisionDetection(places);
  const onBots = hits.filter((hit) => parseDragId(hit.id)?.kind === "bot");
  return onBots.length > 0 ? onBots : hits;
};
