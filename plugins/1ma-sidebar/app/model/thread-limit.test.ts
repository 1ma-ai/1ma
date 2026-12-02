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

  it("keeps a held item past the limit in its place", () => {
    expect(limitItems(ITEMS, 3, (item) => item === "f")).toEqual({
      items: ["a", "b", "c", "f"],
      hiddenCount: 3,
    });
  });
});
