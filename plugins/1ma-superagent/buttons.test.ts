import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const surfaces = ["app.tsx", "src/release/panel.tsx"];

describe("the card and the release panel", () => {
  it.each(surfaces)("%s draws its buttons with the shared Button, not by hand", (file) => {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    expect(source).not.toMatch(/<button\b/);
    expect(source).toMatch(/<Button\b/);
  });
});
