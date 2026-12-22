import { describe, expect, it } from "vitest";
import { limitItems } from "./thread-limit.js";

const ITEMS = ["a", "b", "c", "d", "e", "f", "g"] as const;
const none = () => false;

describe("limitItems", () => {
  it("keeps everything at a limit of 0 or when the list fits", () => {
    expect(limitItems(ITEMS, 0, none)).toEqual({ items: ITEMS, hiddenCount: 0 });
    expect(limitItems(ITEMS, 7, none)).toEqual({ items: ITEMS, hiddenCount: 0 });
  });

  it("shows the first items and counts the rest", () => {
    expect(limitItems(ITEMS, 3, none)).toEqual({
      items: ["a", "b", "c"],
      hiddenCount: 4,
    });
  });

  it("adds the open item after the first ones when it is below them", () => {
    expect(limitItems(ITEMS, 3, (item) => item === "f")).toEqual({
      items: ["a", "b", "c", "f"],
      hiddenCount: 3,
    });
  });

  it("adds no row for an open item among the first ones", () => {
    expect(limitItems(ITEMS, 3, (item) => item === "b")).toEqual({
      items: ["a", "b", "c"],
      hiddenCount: 4,
    });
  });

  it("hides nothing when the open item is the only one below", () => {
    expect(limitItems(ITEMS, 6, (item) => item === "g")).toEqual({
      items: ITEMS,
      hiddenCount: 0,
    });
  });
});
