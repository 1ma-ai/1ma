import { waitFor } from "../lib/servers.mjs";
import { fleet, packages, projects, server } from "./harness.mjs";
import { screenshot, threadLink, waitDrawn } from "./sidebar.mjs";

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

// bb wraps only assistant answers in its selectable-prose element; user
// messages render markdown too, outside it.
export const ANSWER =
  "[data-message-column] > [data-sidebar-swipe-selectable] [data-markdown-preview]";
export const ANSWER_COLOR = "color-mix(in srgb, var(--foreground) 90%, transparent)";

// The palette a new server serves: this commit's package started on an empty
// data folder, asked once its built-in 1ma Theme plugin runs.
export async function newServerAppearance() {
  const fresh = fleet.add("new-server", { env: { BB_SKIP_ONBOARDING: "1" } });
  fresh.packageDir = packages.built;
  fresh.start();
  try {
    await fresh.waitReady();
    await waitFor("the 1ma Theme plugin running on the new server", 120_000, async () => {
      const { plugins } = await fresh.api("GET", "/plugins");
      return plugins.some((plugin) => plugin.id === "1ma-theme" && plugin.status === "running");
    });
    return (await fresh.api("GET", "/system/config")).appearance;
  } finally {
    await fresh.stop();
  }
}

export const usePalette = (id) => server.bb(["theme", "set", id]);

// The type scale of a plugin built against stock bb: the server keeps the
// theme-layer tokens of a plugin sheet that differ from the host's, so such a
// plugin loads these into every page (copied from a stock-built sheet).
export const STOCK_PLUGIN_THEME =
  "@layer theme{:root,:host{--text-xs:.75rem;--text-xs--line-height:calc(1 / .75);--text-sm:.8125rem;--text-sm--line-height:calc(1.25 / .875)}}";

export const px = (value) => Math.round(parseFloat(value) * 10) / 10;
const fontSize = async (locator) => px(await locator.evaluate((n) => getComputedStyle(n).fontSize));

export async function openThread(browser, { device, theme, projectId = projects.alpha, threadId }) {
  const context = await browser.newContext({ ...DEVICES[device], colorScheme: theme });
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(`${server.url}/projects/${projectId}/threads/${threadId}`);
  await waitDrawn(page, page.locator(`${ANSWER} h2`).first(), `typography-${device}-${theme}`);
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
export async function measure(page) {
  const seen = await page.evaluate((prose) => {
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
    const heading = style(`${prose} h2`);
    const paragraph = style(`${prose} p`);
    return {
      phoneScale: matchMedia("(max-width: 767px) and (pointer: coarse)").matches,
      interLoaded: document.fonts.check('16px "Inter Variable"', "Причина"),
      proseFont: style(prose).fontFamily,
      body: paragraph.fontSize,
      answerColor: paragraph.color,
      // bb colors each list item itself.
      listColor: style(`${prose} li`).color,
      heading: { size: heading.fontSize, weight: heading.fontWeight, color: heading.color },
      inlineCode: style(`${prose} p code`).fontSize,
      codeBlock: style(`${prose} pre code`).fontSize,
      composer: style("[data-promptbox-editor-content] .ProseMirror").fontSize,
      composerSurface: {
        radius: style("[data-promptbox]").borderTopLeftRadius,
        shadow: style("[data-promptbox]").boxShadow,
      },
      colors: {
        text: colorOf("var(--1ma-text)"),
        foreground: colorOf("var(--foreground)"),
        muted: colorOf("var(--muted-foreground)"),
        ink: colorOf("var(--ink)"),
      },
    };
  }, ANSWER);
  return {
    ...seen,
    codeFrame: await shapeOf(page.locator(`${ANSWER} pre`).first()),
    userBubble: await shapeOf(
      page.getByText("Why does the widget stop answering at night?").first(),
    ),
  };
}

// The surface an element sits on, as the eye sees it: the element itself or
// its nearest ancestor that paints a background or a border.
function surfaceOf(node) {
  const clear = (color) => /^rgba\(0, 0, 0, 0\)$|^transparent$|\/ 0\)$/.test(color);
  for (let at = node; at instanceof Element; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (!clear(style.backgroundColor) || parseFloat(style.borderTopWidth) > 0) {
      return { radius: style.borderTopLeftRadius, shadow: style.boxShadow };
    }
  }
  throw new Error("the element sits on no painted surface");
}

export const shapeOf = (locator) => locator.evaluate(surfaceOf);
const ownShape = (locator) =>
  locator.evaluate((node) => {
    const style = getComputedStyle(node);
    return { radius: style.borderTopLeftRadius, shadow: style.boxShadow };
  });

// The cards stacked on the composer: an approval card that waits for the
// owner, and the queue of a task that is still working.
export async function measureBanners(page, { name, approvalThread, workingThread, queued }) {
  await page.goto(`${server.url}/projects/${projects.alpha}/threads/${approvalThread}`);
  const approval = page
    .locator('section[aria-label="Approval needed"]')
    .filter({ hasText: "Run the build" })
    .first();
  await waitDrawn(page, approval, `${name}-approval`);
  await shoot(page, `${name}-approval`);
  const approvalCard = await ownShape(approval);
  await page.goto(`${server.url}/projects/${projects.alpha}/threads/${workingThread}`);
  const row = page.locator("[data-queued-message-row]").filter({ hasText: queued }).first();
  await waitDrawn(page, row, `${name}-queued`);
  await shoot(page, `${name}-queued`);
  const queuedList = await ownShape(page.locator('[aria-label="Queued messages"]').first());
  return { approvalCard, queuedList };
}

// The layers of a computed box-shadow that paint: Tailwind lists empty ring
// layers (transparent, zero size) beside the real ones.
export const layersOf = (shadow) => {
  if (shadow === "none") return [];
  const layers = [];
  let depth = 0;
  let start = 0;
  for (let at = 0; at < shadow.length; at += 1) {
    if (shadow[at] === "(") depth += 1;
    if (shadow[at] === ")") depth -= 1;
    if (shadow[at] === "," && depth === 0) {
      layers.push(shadow.slice(start, at).trim());
      start = at + 1;
    }
  }
  layers.push(shadow.slice(start).trim());
  return layers
    .filter((layer) => !/^rgba\(\d+, \d+, \d+, 0\)|^transparent|\/ 0\)/.test(layer))
    .toSorted();
};

// The chrome around the chat: the open task's sidebar row, a menu, a dialog
// title and a settings page. Takes screenshots on the way; returns sizes.
export async function measureChrome(page, { device, name, threadId, threadTitle, statusThreads }) {
  if (device === "phone") {
    await page
      .getByRole("button", { name: /^toggle sidebar/i })
      .first()
      .click();
  }
  // The row's link is an empty overlay; the title sits beside it.
  const row = threadLink(page, threadId)
    .locator("xpath=..")
    .locator(".bb-thread-title")
    .getByText(threadTitle, { exact: true });
  await row.waitFor({ timeout: 10_000 });
  const sidebarRow = await fontSize(row);
  const rowShape = {
    link: (await ownShape(threadLink(page, threadId))).radius,
    row: (
      await ownShape(
        threadLink(page, threadId).locator("xpath=ancestor::*[@data-sidebar-rename-row][1]"),
      )
    ).radius,
  };
  const glyph = (id) =>
    threadLink(page, id)
      .locator("xpath=ancestor::*[.//*[@data-sidebar-thread-trailing]][1]")
      .locator("[data-sidebar-thread-trailing] [data-thread-status-glyph] > *")
      .first();
  const working = glyph(statusThreads.working);
  await working.waitFor({ timeout: 30_000 });
  const done = glyph(statusThreads.done);
  await done.waitFor({ timeout: 30_000 });
  const status = {
    working: await working.evaluate((n) => getComputedStyle(n).color),
    done: await done.evaluate((n) => {
      const style = getComputedStyle(n);
      return { color: style.backgroundColor, width: style.width, height: style.height };
    }),
  };

  // Phones show no tooltips.
  let tooltip = null;
  if (device === "desktop") {
    await page.getByText("Alpha", { exact: true }).first().hover();
    await page.getByRole("button", { name: "New task in Alpha", exact: true }).hover();
    const tip = page
      .locator("[data-radix-popper-content-wrapper] > [data-side]")
      .filter({ hasText: "New task in Alpha" })
      .first();
    await tip.waitFor({ timeout: 10_000 });
    tooltip = (await ownShape(tip)).radius;
    await page.mouse.move(0, 0);
    await tip.waitFor({ state: "detached", timeout: 10_000 });
  }

  // The project row's trailing controls cover its actions button for the
  // pointer; the keyboard opens the same menu.
  await page.getByRole("button", { name: "Alpha actions", exact: true }).focus();
  await page.keyboard.press("Enter");
  const item = page.getByRole("menuitem").first();
  await item.waitFor({ timeout: 10_000 });
  await shoot(page, `${name}-menu`);
  const menuItem = await fontSize(item);
  const menuItemRadius = (await ownShape(item)).radius;
  // Phones show menus in a drawer.
  const menu =
    device === "desktop"
      ? await page.getByRole("menu").evaluate((n) => {
          const style = getComputedStyle(n);
          return { radius: style.borderTopLeftRadius, shadow: style.boxShadow };
        })
      : null;

  // "Remove" only asks for confirmation; Escape closes the question. Phones
  // show it in a drawer beside the sidebar's own.
  await page.getByRole("menuitem", { name: "Remove", exact: true }).click();
  const question = page.getByRole("dialog", { name: "Remove Alpha?", exact: true });
  const title = question.getByRole("heading", { name: "Remove Alpha?", exact: true });
  await title.waitFor({ timeout: 10_000 });
  await shoot(page, `${name}-dialog`);
  const dialogTitle = await fontSize(title);
  const dialog = await ownShape(question);
  const cancel = question.getByRole("button", { name: "Cancel", exact: true });
  const remove = question.getByRole("button", { name: "Remove project", exact: true });
  // The dialog focuses a button as it opens, after a keyboard-opened menu
  // with a visible focus ring; the shapes below are of buttons at rest.
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
  const outlineButton = await ownShape(cancel);
  const fillButton = await ownShape(remove);
  // Pressed: the pointer goes down on the button and comes up elsewhere, so
  // nothing is clicked.
  const pressed = async (button) => {
    await button.hover();
    await page.mouse.down();
    const shape = await ownShape(button);
    await title.hover();
    await page.mouse.up();
    return shape.shadow;
  };
  const outlinePressed = await pressed(cancel);
  const fillPressed = await pressed(remove);
  await page.keyboard.press("Escape");
  await title.waitFor({ state: "detached", timeout: 10_000 });

  await page.goto(`${server.url}/settings`);
  const section = page.locator("section[data-settings-anchor] h2").first();
  await waitDrawn(page, section, `${name}-settings`);
  const label = page.locator("[data-control-placement] > div:first-child p:first-child").first();
  await shoot(page, `${name}-settings`);
  const settingsGroup = (await shapeOf(page.locator("[data-control-placement]").first())).radius;
  return {
    sidebarRow,
    status,
    menuItem,
    menu,
    dialogTitle,
    shapes: {
      row: rowShape,
      menuItem: menuItemRadius,
      dialog,
      outlineButton,
      outlinePressed,
      fillButton,
      fillPressed,
      tooltip,
      settingsGroup,
    },
    settingsTitle: await fontSize(section),
    settingsLabel: {
      size: await fontSize(label),
      weight: await label.evaluate((n) => getComputedStyle(n).fontWeight),
    },
  };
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

// Shadows as the browser serializes them, to find them in a computed
// box-shadow (Tailwind lists its empty ring layers before the shadow).
export const shadowsOf = (page, values) =>
  page.evaluate(
    (list) =>
      list.map((value) => {
        const probe = document.createElement("div");
        probe.style.boxShadow = value;
        document.body.append(probe);
        const shadow = getComputedStyle(probe).boxShadow;
        probe.remove();
        return shadow;
      }),
    values,
  );

export const shoot = (page, name) => screenshot(page, `typography-${name}`);
