import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("./themes/1ma.css", import.meta.url), "utf8");

function block(selector: string): string {
  const start = css.indexOf(`${selector} {`);
  expect(start, `block ${selector}`).toBeGreaterThanOrEqual(0);
  const end = css.indexOf("\n}", start);
  return css.slice(start, end);
}

function tokens(text: string): Map<string, string> {
  return new Map(
    Array.from(text.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g), (m) => [m[1]!, m[2]!.trim()]),
  );
}

const anchorsAndAccent = ["--canvas", "--ink", "--primary", "--primary-foreground"];
const textTiers = ["--muted-foreground", "--subtle-foreground", "--readback-foreground"];
const semantic = [
  "--destructive",
  "--destructive-foreground",
  "--destructive-text",
  "--warning",
  "--warning-text",
  "--attention",
  "--success",
  "--diff-added",
  "--diff-removed",
  "--pr-merged",
];
const textRoles = [
  "--foreground",
  "--card-foreground",
  "--popover-foreground",
  "--secondary-foreground",
  "--accent-foreground",
  "--attention-foreground",
  "--pill-foreground",
  "--sidebar-foreground",
  "--sidebar-accent-foreground",
];
const fonts = ["--font-sans", "--font-serif", "--font-mono", "--font-terminal"];
const ansi = [
  ...Array.from({ length: 16 }, (_, i) => `--ansi-${i}`),
  ...Array.from({ length: 16 }, (_, i) => `--ansi-bg-fg-${i}`),
];

describe("1ma theme stylesheet", () => {
  const light = tokens(block(":root,\n.light"));
  const dark = tokens(block(".dark"));

  it("sets every documented bb theme token for light mode", () => {
    for (const token of [
      ...anchorsAndAccent,
      ...textTiers,
      ...semantic,
      ...fonts,
      ...ansi,
      "--radius",
    ]) {
      expect(light.has(token), token).toBe(true);
    }
  });

  it("re-sets the mode-dependent colors for dark mode", () => {
    for (const token of [...anchorsAndAccent, ...textTiers, ...semantic, ...ansi]) {
      expect(dark.has(token), token).toBe(true);
    }
  });

  it("keeps light and dark anchors readable: dark canvas is dark, light canvas is light", () => {
    expect(light.get("--canvas")).toMatch(/^oklch\(1 /);
    expect(dark.get("--canvas")).toMatch(/^oklch\(0\.1/);
  });

  it("does not pin internal bb tokens that must keep deriving from the anchors", () => {
    for (const token of [
      "--background",
      "--card",
      "--sidebar",
      "--border",
      "--file-accent",
      "--ring",
    ]) {
      expect(light.has(token), token).toBe(false);
      expect(dark.has(token), token).toBe(false);
    }
  });

  it("keeps bb's anchors, so surfaces and borders do not move", () => {
    // bb derives surfaces, hover fills and borders from --ink and --canvas;
    // 1ma changes text through the text roles only.
    expect(light.get("--ink")).toBe("oklch(0.3211 0 0)");
    expect(light.get("--canvas")).toBe("oklch(1 0 0)");
    expect(dark.get("--ink")).toBe("oklch(0.81 0 0)");
    expect(dark.get("--canvas")).toBe("oklch(0.195 0 0)");
  });

  it("points every text role bb ties to --ink at the 1ma text color in both modes", () => {
    for (const mode of [light, dark]) {
      expect(mode.has("--1ma-text")).toBe(true);
      for (const role of textRoles) expect(mode.get(role), role).toBe("var(--1ma-text)");
    }
  });

  it("uses Inter first and no ui-monospace", () => {
    expect(light.get("--font-sans")).toMatch(/^"Inter Variable", Inter,/);
    expect(light.get("--font-mono")).not.toContain("ui-monospace");
  });

  it("sets 14px desktop and 16px phone body text, phone block after the desktop one", () => {
    const desktop = css.indexOf(":root {\n  --text-2xs");
    const phone = css.indexOf("@media (max-width: 767px) and (pointer: coarse) {\n  :root {");
    expect(desktop, "desktop scale").toBeGreaterThanOrEqual(0);
    expect(phone, "phone scale").toBeGreaterThan(desktop);
    const desktopTokens = tokens(css.slice(desktop, css.indexOf("\n}", desktop)));
    const phoneTokens = tokens(css.slice(phone, css.indexOf("\n  }", phone)));
    expect(desktopTokens.get("--text-sm")).toBe("0.875rem");
    // The phone block replaces bb's own phone set, so it repeats all of it.
    for (const token of ["--text-2xs", "--text-xs", "--text-sm", "--text-base"]) {
      expect(phoneTokens.has(token), token).toBe(true);
    }
    expect(phoneTokens.get("--text-sm")).toBe("1rem");
    expect(phoneTokens.get("--text-base")).toBe("1rem");
  });

  it("colors the working, waiting and unread status glyphs in both modes, and leaves failed and queued alone", () => {
    const statusTokens = ["--1ma-status-working", "--1ma-status-input", "--1ma-status-unread"];
    for (const mode of [light, dark]) {
      for (const token of statusTokens) expect(mode.get(token), token).toMatch(/^oklch\(/);
    }
    const flat = css.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")");
    const rule = (states: string[], property: string, token: string) => {
      const selector = states.map((state) => `[data-thread-status-glyph="${state}"]`).join(", ");
      const wanted = states.length > 1 ? `:is(${selector}) > * {` : `${selector} > * {`;
      const start = flat.indexOf(wanted);
      expect(start, wanted).toBeGreaterThanOrEqual(0);
      expect(flat.slice(start, flat.indexOf("}", start))).toContain(`${property}: var(${token});`);
    };
    rule(
      [
        "runtime",
        "workflow",
        "background-agent",
        "background-command",
        "plan-mode",
        "working-draft",
      ],
      "color",
      "--1ma-status-working",
    );
    rule(["waiting-for-input"], "color", "--1ma-status-input");
    rule(["unread-success"], "background-color", "--1ma-status-unread");
    for (const state of ["unread-error", "queued-failed", "queued-waiting", "draft"]) {
      expect(css, state).not.toContain(`[data-thread-status-glyph="${state}"]`);
    }
  });

  it("rounds the composer box to 16px with a lighter shadow in both modes", () => {
    expect(light.get("--1ma-composer-shadow")).toBe("0 1px 2px rgb(0 0 0 / 5%)");
    expect(dark.get("--1ma-composer-shadow")).toBe("0 14px 32px -18px rgb(0 0 0 / 75%)");
    const flat = css.replace(/\s+/g, " ").replace(/\( /g, "(").replace(/ \)/g, ")");
    const block = (selector: string) => {
      const start = flat.indexOf(`${selector} {`);
      expect(start, selector).toBeGreaterThanOrEqual(0);
      return flat.slice(start, flat.indexOf("}", start));
    };
    expect(block(":is([data-promptbox], [data-composer-placeholder])")).toContain(
      "border-radius: 1rem;",
    );
    expect(block("[data-promptbox]")).toContain("box-shadow: var(--1ma-composer-shadow);");
    expect(css).not.toContain("[data-promptbox-submit-action]");
    expect(css).not.toContain("[data-promptbox-editor-scroll]");
  });

  it("stays within bb's stylesheet limits and avoids @scope", () => {
    expect(Buffer.byteLength(css, "utf8")).toBeLessThan(256 * 1024);
    expect(css).not.toContain("@scope");
  });
});
