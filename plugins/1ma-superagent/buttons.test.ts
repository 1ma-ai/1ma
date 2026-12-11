import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buttonVariants } from "./components/ui/button.js";
import { cn } from "./lib/utils.js";

const surfaces = ["app.tsx", "src/release/panel.tsx"];

describe("the card and the release panel", () => {
  it.each(surfaces)("%s draws its buttons with the shared Button, not by hand", (file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(source).not.toMatch(/<button\b/);
    expect(source).toMatch(/<Button\b/);
  });
});

describe("an answer option of the card", () => {
  it("takes the question option's corner and wraps a long label onto more lines", async () => {
    const { ANSWER_OPTION_CLASS } = await import("./src/answer-option.js");
    for (const variant of ["default", "outline"] as const) {
      const classes = cn(buttonVariants({ variant, size: "sm" }), ANSWER_OPTION_CLASS).split(" ");
      expect(classes).toEqual(
        expect.arrayContaining(["rounded-compact", "whitespace-normal", "h-auto", "min-h-8"]),
      );
      expect(classes).not.toContain("rounded-md");
      expect(classes).not.toContain("whitespace-nowrap");
      expect(classes).not.toContain("h-8");
    }
    const card = readFileSync(new URL("app.tsx", import.meta.url), "utf8");
    expect(card).toMatch(/onClick=\{\(\) => choose\(option\.id\)\}/);
    expect(card.match(/className=\{ANSWER_OPTION_CLASS\}/g)).toHaveLength(1);
  });
});
