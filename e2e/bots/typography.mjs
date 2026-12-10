import { projects, server } from "./harness.mjs";
import { screenshot, waitDrawn } from "./sidebar.mjs";

export const PALETTE = "plugin:1ma-theme:1ma";
export const BB_PALETTE = "default";

export const DEVICES = {
  desktop: { viewport: { width: 1440, height: 900 } },
  // A phone as bb sees one: narrow and a coarse pointer, so bb's (and the
  // theme's) phone type scale applies.
  phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
};

// The answer the stub agent gives: a heading, inline code, a list and a code
// block, in Russian like 1ma's users write. No "]": it ends the stub command.
export const SAMPLE_ANSWER = [
  "## Причина",
  "",
  "В настройках включён ночной режим: с `22:00` до `09:00` бот только собирает заявки.",
  "",
  "- Расписание было задано в UTC, а не по Москве",
  "- Поэтому ночь начиналась уже в 19:00",
  "",
  "```yaml",
  'night_mode: { from: "22:00", to: "09:00", tz: "Europe/Moscow" }',
  "```",
  "",
  "Исправил часовой пояс. Проверьте вечером: до 22:00 бот должен отвечать сам.",
].join("\n");

export const usePalette = (id) => server.bb(["theme", "set", id]);

export async function openThread(browser, { device, theme, projectId = projects.alpha, threadId }) {
  const context = await browser.newContext({ ...DEVICES[device], colorScheme: theme });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(`${server.url}/projects/${projectId}/threads/${threadId}`);
  await waitDrawn(
    page,
    page.locator("[data-message-column] [data-markdown-preview] h2").first(),
    `typography-${device}-${theme}`,
  );
  await page.evaluate(() => document.fonts.ready);
  return { context, page, problems };
}

// Waits until the page applies the palette the server serves.
export async function waitPalette(page, id) {
  await page.waitForFunction(
    (wanted) => {
      const sheet = document.getElementById("bb-app-theme")?.textContent ?? "";
      return wanted === "default" ? !sheet.includes("--1ma-text") : sheet.includes("--1ma-text");
    },
    id,
    { timeout: 30_000 },
  );
}

// What the theme promises, read from rendered elements: sizes and weights as
// the browser computes them, and colors compared through probe elements so
// that both sides go through the same color serialization.
export function measure(page) {
  return page.evaluate(() => {
    const style = (selector) => {
      const node = document.querySelector(selector);
      if (node === null) throw new Error(`not drawn: ${selector}`);
      return getComputedStyle(node);
    };
    const colorOf = (value) => {
      const probe = document.createElement("span");
      probe.style.color = value;
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    };
    const prose = "[data-message-column] [data-markdown-preview]";
    const heading = style(`${prose} h2`);
    return {
      phoneScale: matchMedia("(max-width: 767px) and (pointer: coarse)").matches,
      interLoaded: document.fonts.check('16px "Inter Variable"', "Причина"),
      proseFont: style(prose).fontFamily,
      body: style(`${prose} p`).fontSize,
      heading: { size: heading.fontSize, weight: heading.fontWeight, color: heading.color },
      inlineCode: style(`${prose} p code`).fontSize,
      codeBlock: style(`${prose} pre code`).fontSize,
      composer: style("[data-promptbox-editor-content] .ProseMirror").fontSize,
      colors: {
        text: colorOf("var(--1ma-text)"),
        foreground: colorOf("var(--foreground)"),
        muted: colorOf("var(--muted-foreground)"),
        ink: colorOf("var(--ink)"),
      },
    };
  });
}

export const colorsOf = (page, values) =>
  page.evaluate(
    (list) =>
      list.map((value) => {
        const probe = document.createElement("span");
        probe.style.color = value;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      }),
    values,
  );

export const shoot = (page, name) => screenshot(page, `typography-${name}`);
