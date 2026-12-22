import { describe, expect, it } from "vitest";
import { withoutQuiet } from "./quiet.js";

describe("withoutQuiet", () => {
  it.each([
    "[quiet]",
    " [quiet]\n",
    "`[quiet]`",
    "**[Quiet]**",
    '"[quiet]".',
    "[quiet]\n\n[quiet]\n[quiet]",
  ])("says nothing for %j", (answer) => expect(withoutQuiet(answer)).toBeNull());

  it.each([
    ["The report is ready.\n\n[quiet]", "The report is ready."],
    ["`[quiet]`\nThe report is ready.", "The report is ready."],
    ["Ready.\n[quiet]\n\n[quiet]", "Ready."],
    ["[quiet]\n[quiet]\nReady.", "Ready."],
    ["I answer [quiet] when nobody asks me.", "I answer [quiet] when nobody asks me."],
    ["Quiet", "Quiet"],
    ["One\n\nTwo", "One\n\nTwo"],
  ])("keeps the answer of %j", (answer, kept) => expect(withoutQuiet(answer)).toBe(kept));
});
