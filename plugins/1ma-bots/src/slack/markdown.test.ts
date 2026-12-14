import { describe, expect, it } from "vitest";
import { chunkMarkdown } from "./markdown.js";

describe("chunkMarkdown", () => {
  it("keeps a short text whole and gives nothing for an empty one", () => {
    expect(chunkMarkdown("Hello\r\nworld")).toEqual(["Hello\nworld"]);
    expect(chunkMarkdown("  \n ")).toEqual([]);
  });

  it("cuts at the end of a line that fits", () => {
    expect(chunkMarkdown("aaaa\nbbbb\ncccc", 10)).toEqual(["aaaa\nbbbb", "cccc"]);
  });

  it("closes a cut code block and opens it again with its language", () => {
    const parts = chunkMarkdown("```ts\nconst a = 1;\nconst b = 2;\n```\nafter", 24);
    expect(parts).toEqual(["```ts\nconst a = 1;\n```", "```ts\nconst b = 2;\n```", "after"]);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(24);
  });

  it("cuts a line too long for any part without splitting a surrogate pair", () => {
    const parts = chunkMarkdown(`${"a".repeat(4)}😀${"b".repeat(4)}`, 5);
    expect(parts.join("")).toBe(`${"a".repeat(4)}😀${"b".repeat(4)}`);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(5);
      expect(part).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u);
    }
  });

  it("keeps room for the closing of a block that opens near the end of a part", () => {
    const text = `${"a".repeat(11_995)}\n~~~\nx\n~~~`;
    const parts = chunkMarkdown(text);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(12_000);
    expect(parts).toEqual(["a".repeat(11_995), "~~~\nx\n~~~"]);
  });

  it("keeps every part within the limit inside a long code block", () => {
    const code = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    const parts = chunkMarkdown(`~~~\n${code}\n~~~`, 40);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(40);
      expect(part.startsWith("~~~")).toBe(true);
      expect(part.endsWith("~~~")).toBe(true);
    }
    expect(parts.map((part) => part.split("\n").slice(1, -1).join("\n")).join("\n")).toBe(code);
  });
});
