import { describe, expect, it } from "vitest";
import { chunkMarkdown } from "./markdown.js";

// Parts of Markdown that can be cut.
const chunks = (text: string, max?: number) => {
  const parts = chunkMarkdown(text, max);
  if (parts === null) throw new Error("no parts");
  return parts;
};

describe("chunkMarkdown", () => {
  it("keeps a short text whole and gives nothing for an empty one", () => {
    expect(chunks("Hello\r\nworld")).toEqual(["Hello\nworld"]);
    expect(chunks("  \n ")).toEqual([]);
  });

  it("cuts at the end of a line that fits", () => {
    expect(chunks("aaaa\nbbbb\ncccc", 10)).toEqual(["aaaa\nbbbb", "cccc"]);
  });

  it("closes a cut code block and opens it again with its language", () => {
    const parts = chunks("```ts\nconst a = 1;\nconst b = 2;\n```\nafter", 24);
    expect(parts).toEqual(["```ts\nconst a = 1;\n```", "```ts\nconst b = 2;\n```", "after"]);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(24);
  });

  it("cuts a line too long for any part without splitting a surrogate pair", () => {
    const parts = chunks(`${"a".repeat(4)}😀${"b".repeat(4)}`, 5);
    expect(parts.join("")).toBe(`${"a".repeat(4)}😀${"b".repeat(4)}`);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(5);
      expect(part).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/u);
    }
  });

  it("keeps room for the closing of a block that opens near the end of a part", () => {
    const text = `${"a".repeat(11_995)}\n~~~\nx\n~~~`;
    const parts = chunks(text);
    for (const part of parts) expect(part.length).toBeLessThanOrEqual(12_000);
    expect(parts).toEqual(["a".repeat(11_995), "~~~\nx\n~~~"]);
  });

  it("keeps every part within the limit inside a long code block", () => {
    const code = Array.from({ length: 50 }, (_, index) => `line ${index}`).join("\n");
    const parts = chunks(`~~~\n${code}\n~~~`, 40);
    for (const part of parts) {
      expect(part.length).toBeLessThanOrEqual(40);
      expect(part.startsWith("~~~")).toBe(true);
      expect(part.endsWith("~~~")).toBe(true);
    }
    expect(parts.map((part) => part.split("\n").slice(1, -1).join("\n")).join("\n")).toBe(code);
  });

  it("takes a fence with words after it, inside a block, for code", () => {
    expect(chunks("```\na\n```js\nb\n```", 13)).toEqual([
      "```\na\n```",
      "```\n```js\n```",
      "```\nb\n```",
    ]);
  });

  it("gives no parts when a fence line does not fit a part whole", () => {
    expect(chunkMarkdown(`\`\`\`js${"a".repeat(20)}\nb\n\`\`\``, 12)).toBeNull();
    expect(chunkMarkdown(`\`\`\`\nab\n\`\`\`${" ".repeat(20)}\nc`, 12)).toBeNull();
  });

  it("gives no parts when a reopened block leaves no room for a character", () => {
    expect(chunkMarkdown("~~~lang\nabcdefgh\n~~~", 12)).toBeNull();
    expect(chunkMarkdown("~~~lang\n😀\n~~~", 13)).toBeNull();
    expect(chunkMarkdown(`~~~${"a".repeat(11_992)}\nx\n~~~`)).toBeNull();
    expect(chunkMarkdown(`~~~${"a".repeat(11_992)}\n😀\n~~~`)).toBeNull();
  });

  it("keeps every part within the limit, or gives none, for any Markdown", () => {
    let seed = 7;
    const next = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pieces = ["```", "~~~lang", "~~~~", "a", "word ", "😀", "x".repeat(30), "", "  ```js"];
    for (let round = 0; round < 2_000; round += 1) {
      const lines = Array.from({ length: 1 + Math.floor(next() * 8) }, () =>
        Array.from(
          { length: Math.floor(next() * 4) },
          () => pieces[Math.floor(next() * pieces.length)],
        ).join(""),
      );
      const text = lines.join("\n");
      const max = 4 + Math.floor(next() * 40);
      const parts = chunkMarkdown(text, max);
      if (parts === null) continue;
      for (const part of parts) {
        expect(part.length, JSON.stringify({ text, max })).toBeLessThanOrEqual(max);
        expect(part.trim(), JSON.stringify({ text, max })).not.toBe("");
      }
    }
  });
});
