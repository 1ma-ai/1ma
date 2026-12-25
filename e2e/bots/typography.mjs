import { waitFor } from "../lib/servers.mjs";
import { BOTS, fleet, packages, projects, server } from "./harness.mjs";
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
    userBubble: await page
      .getByText("Why does the widget stop answering at night?")
      .first()
      .evaluate(bubbleOf),
  };
}

// The person's message: its bubble, and how much of the column it may take.
function bubbleOf(node) {
  const bubble = node.closest("[data-message-column] .rounded-xl");
  const message = node.closest("[data-message-column] > *");
  if (bubble === null || message === null) throw new Error("no message bubble");
  const style = getComputedStyle(bubble);
  return {
    radius: style.borderTopLeftRadius,
    border: style.borderTopWidth,
    inset: style.padding,
    filled: !/^rgba\(0, 0, 0, 0\)$|^transparent$|\/ 0\)$/.test(style.backgroundColor),
    widest: getComputedStyle(message).maxWidth,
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
// t3's inner line of an outline button or trigger lives on its ::before.
const lineOf = (locator) =>
  locator.evaluate((node) => getComputedStyle(node, "::before").boxShadow);
const blurActive = (page) =>
  page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
  });
// A control drawn before the settings it shows have loaded is disabled.
const waitEnabled = (page, locator) =>
  locator.and(page.locator(":enabled")).waitFor({ timeout: 30_000 });

// The cards stacked on the composer: an approval card that waits for the
// owner, the queue of a task that is still working, and a question card with
// two questions (tabs) whose first one takes a typed answer.
export async function measureBanners(
  page,
  { name, approvalThread, workingThread, queued, questionThread },
) {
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
  return {
    approvalCard,
    queuedList,
    question: await measureQuestion(page, { name, questionThread }),
  };
}

async function measureQuestion(page, { name, questionThread }) {
  await page.goto(`${server.url}/projects/${projects.alpha}/threads/${questionThread}`);
  const card = page.locator('section[data-testid="user-question-banner"]').first();
  const tabs = card.locator("[data-question-tabs] > div");
  await waitDrawn(page, tabs.nth(1), `${name}-question`);
  // The header keeps the same space above and below its text however many
  // lines the text takes; a copy of the header, appended beside it, wraps.
  const header = await card.evaluate((section) => {
    const row = section.querySelector(":scope > div");
    const gaps = (box) => {
      const label = box.querySelector("span[title]");
      const outer = box.getBoundingClientRect();
      const text = label.getBoundingClientRect();
      const style = getComputedStyle(box);
      return {
        gaps: [
          Math.round(text.top - outer.top - parseFloat(style.borderTopWidth)),
          Math.round(outer.bottom - parseFloat(style.borderBottomWidth) - text.bottom),
        ],
        lines: Math.round(text.height / parseFloat(getComputedStyle(label).lineHeight)),
      };
    };
    const oneLine = gaps(row);
    const copy = row.cloneNode(true);
    copy.setAttribute("aria-hidden", "true");
    for (const node of copy.querySelectorAll("[id]")) node.removeAttribute("id");
    copy.querySelector("span[title]").textContent = Array(12)
      .fill("Which schedule should the bot keep")
      .join(" ");
    row.after(copy);
    const wrapped = gaps(copy);
    copy.remove();
    return { oneLine, wrapped };
  });
  // The tab's own button is the hit area; the tab paints on its wrapper.
  await tabs.nth(0).getByRole("button").click();
  const option = card.locator("fieldset button[aria-pressed]").first();
  await option.waitFor({ timeout: 10_000 });
  await blurActive(page);
  const shapes = {
    card: await ownShape(card),
    tab: (await ownShape(tabs.nth(0))).radius,
    option: (await ownShape(option)).radius,
  };
  const other = card.getByRole("button", { name: "Other…", exact: true });
  if ((await other.getAttribute("aria-pressed")) !== "true") await other.click();
  const field = card.getByRole("textbox", { name: "Schedule answer", exact: true });
  await field.waitFor({ timeout: 10_000 });
  // A focused field drops its shadow; the shape at rest is wanted.
  await blurActive(page);
  await shoot(page, `${name}-question`);
  const freeText = await ownShape(field);
  // The last question unanswered: its submit button is disabled.
  await tabs.nth(1).getByRole("button").click();
  const submit = card.getByRole("button", { name: /^Submit/ });
  await submit.and(page.locator(":disabled")).waitFor({ timeout: 10_000 });
  return {
    ...shapes,
    header,
    freeText,
    disabledButton: (await ownShape(submit)).shadow,
    submit: await roundness(submit),
    back: await roundness(card.getByRole("button", { name: "Back", exact: true })),
  };
}

// A corner that reaches half the control's height reads "round".
const roundness = (locator) =>
  locator.evaluate((node) => {
    const radius = getComputedStyle(node).borderTopLeftRadius;
    return parseFloat(radius) >= node.getBoundingClientRect().height / 2 ? "round" : radius;
  });

// The phone composer unfolds after the first key and cuts off what sticks out
// of it until then: a box in the page is not yet a box on the screen. Waits
// until the element's centre is what a finger there would touch, at rest.
async function inSight(page, locator) {
  const node = await locator.elementHandle();
  await page.waitForFunction(
    (element) => {
      const box = element.getBoundingClientRect();
      const last = element.dataset.lastSeen;
      element.dataset.lastSeen = [box.x, box.y, box.width, box.height].join();
      if (box.width === 0 || last !== element.dataset.lastSeen) return false;
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return element.contains(hit);
    },
    node,
    { polling: 100, timeout: 10_000 },
  );
}

// Whether quiet text takes the palette's quiet colour whole, as in t3, and not
// faded on top of it.
const quietness = (locator, pseudo = null) =>
  locator.evaluate((node, part) => {
    const probe = document.createElement("span");
    probe.style.color = "var(--subtle-foreground)";
    document.body.append(probe);
    const quiet = getComputedStyle(probe).color;
    probe.remove();
    const { color, opacity } = getComputedStyle(node, part);
    return color === quiet && opacity === "1" ? "whole" : `${color} at ${opacity}`;
  }, pseudo);

// The steps the sample's agent ran before it answered: finished rows keep
// their grey whole, a failed one too, and so does the folded group's count of
// errors.
export async function measureSteps(page, name) {
  const rows = page.locator("[data-timeline-row-id]");
  const step = (command) =>
    rows.filter({ hasText: new RegExp(`^\\s*Ran( command)?\\s*${command}`) }).last();
  const failed = step("pnpm test");
  // An ended turn folds its steps: open what stands above them.
  const fold = rows.getByRole("button", { name: /^(Worked|Ran \d)/, expanded: false }).first();
  await failed.or(fold).first().waitFor({ timeout: 10_000 });
  for (let depth = 0; depth < 3 && (await failed.count()) === 0; depth += 1) {
    await fold.click();
    await failed.or(fold).first().waitFor({ timeout: 10_000 });
  }
  await failed.scrollIntoViewIfNeeded();
  await page.mouse.move(1, 1);
  const toneOf = (locator) =>
    locator.evaluate(async (node) => {
      const running = document.getAnimations().filter((run) => {
        const { iterations } = run.effect.getComputedTiming();
        return iterations !== Infinity;
      });
      await Promise.all(running.map((run) => run.finished.catch(() => undefined)));
      const colorOf = (value) => {
        const probe = document.createElement("span");
        probe.style.color = value;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const { color } = getComputedStyle(node);
      const tone =
        color === colorOf("var(--destructive-text)")
          ? "red"
          : [colorOf("var(--muted-foreground)"), colorOf("var(--subtle-foreground)")].includes(
                color,
              )
            ? "grey"
            : color === colorOf("var(--foreground)")
              ? "text"
              : color;
      let opacity = 1;
      for (let part = node; part !== null; part = part.parentElement) {
        opacity *= Number(getComputedStyle(part).opacity);
      }
      return opacity === 1 ? tone : `${tone} at ${opacity}`;
    });
  const verb = (row) => row.getByText(/^Ran/).first();
  const icon = (row) => row.locator("svg").first();
  const tonesOf = async (row, command) => ({
    icon: await toneOf(icon(row)),
    verb: await toneOf(verb(row)),
    command: await toneOf(row.getByText(command, { exact: true }).first()),
  });
  const tones = {
    done: await tonesOf(step("pnpm build"), "pnpm build"),
    failed: await tonesOf(failed, "pnpm test"),
    failedStatus: await toneOf(failed.getByText("error", { exact: true }).first()),
    groupErrors: await toneOf(rows.getByText("1 error", { exact: true }).first()),
  };
  await shoot(page, `${name}-steps`);
  return tones;
}

// The composer's hint and its own popups on the sample thread: the suggestions typed "@"
// opens and, on desktops, the model picker's popover and the pane
// arrangement menu (phones show both in drawers).
export async function measureComposer(page, { device, name, threadId, splitThreadId }) {
  const editor = page.locator("[data-promptbox-editor-content] .ProseMirror").first();
  const hint = await quietness(editor.locator("p.is-editor-empty").first(), "::before");
  await editor.click();
  await page.keyboard.type("@");
  // The popup host only positions the menu; its child paints.
  const panel = page.locator("[data-promptbox-typeahead-menu] > div").first();
  await panel.waitFor({ timeout: 10_000 });
  await inSight(page, panel);
  await shoot(page, `${name}-suggestions`);
  const suggestions = await ownShape(panel);
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached", timeout: 10_000 });
  await page.keyboard.press("Backspace");
  await blurActive(page);
  if (device !== "desktop") {
    return { hint, suggestions, popover: null, paneMenu: null, moveTile: null, modelTone: null };
  }

  // The model name is grey at rest and takes the text colour under the
  // pointer and while its popover is open, as in t3. The pointer
  // rests in the page's corner, away from the trigger.
  const picker = page.getByRole("button", { name: /^Provider, model and reasoning/ }).first();
  const toneOf = () =>
    picker.evaluate(async (node) => {
      await Promise.all(node.getAnimations().map((run) => run.finished));
      const colorOf = (value) => {
        const probe = document.createElement("span");
        probe.style.color = value;
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      };
      const color = getComputedStyle(node).color;
      if (color === colorOf("var(--muted-foreground)")) return "muted";
      if (color === colorOf("var(--foreground)")) return "foreground";
      return color;
    });
  await page.mouse.move(1, 1);
  const rest = await toneOf();
  await picker.hover();
  const hover = await toneOf();
  await picker.click();
  const popover = page.locator(`[id="${await picker.getAttribute("aria-controls")}"]`);
  await popover.waitFor({ timeout: 10_000 });
  await page.mouse.move(1, 1);
  const open = await toneOf();
  await shoot(page, `${name}-model-picker`);
  const popoverShape = await ownShape(popover);
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "detached", timeout: 10_000 });
  const modelTone = { rest, hover, open };

  // A pane has the arrangement menu only in a split: a second task opens
  // beside this one and its pane closes again.
  await threadLink(page, splitThreadId).click({ modifiers: ["ControlOrMeta"] });
  const arrange = page.getByRole("button", { name: /^Maximize pane/ }).first();
  await arrange.waitFor({ timeout: 10_000 });
  await arrange.focus();
  await page.keyboard.press("ArrowDown");
  const menu = page.getByRole("menu", { name: "Pane arrangement", exact: true });
  await menu.waitFor({ timeout: 10_000 });
  // The shot shows the menu once its fade-in has ended.
  await menu.evaluate((node) =>
    Promise.all(node.getAnimations({ subtree: true }).map((run) => run.finished)),
  );
  await shoot(page, `${name}-pane-menu`);
  const paneMenu = await ownShape(menu);
  const moveTile = (await ownShape(menu.getByRole("menuitem", { name: "Move left", exact: true })))
    .radius;
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached", timeout: 10_000 });
  await page.getByRole("button", { name: "Close pane", exact: true }).last().click();
  await arrange.waitFor({ state: "detached", timeout: 10_000 });
  await page.goto(`${server.url}/projects/${projects.alpha}/threads/${threadId}`);
  await waitDrawn(page, page.locator(`${ANSWER} h2`).first(), `${name}-after-split`);
  return { hint, suggestions, popover: popoverShape, paneMenu, moveTile, modelTone };
}

// A dialog of the 1ma-bots plugin: removing a bot asks first; Escape
// closes the question.
// The offer to compact before sending. The server makes it only for a
// provider that reports a prompt-cache lifetime, which the e2e stub does
// not, so the sample task's timeline and head state carry the offer as such
// a server sends it once the cache has expired. Desktops show a toggle,
// phones a picker trigger.
export async function measureCompactChip(page, { device, name, threadId }) {
  const offer = {
    usedTokens: 120_000,
    modelContextWindow: 200_000,
    estimated: false,
    compactionOfferAt: new Date(Date.now() - 60_000).toISOString(),
  };
  const pattern = new RegExp(`/api/v1/threads/${threadId}/(timeline|head-state)(\\?|$)`);
  const withOffer = async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    if (!("delta" in body)) body.contextWindowUsage = offer;
    await route.fulfill({ response, json: body });
  };
  await page.route(pattern, withOffer);
  try {
    await page.goto(`${server.url}/projects/${projects.alpha}/threads/${threadId}`);
    const chip = page.getByRole("button", {
      name: device === "desktop" ? /^Compact .+ tokens before sending$/ : /^Prompt cache expired:/,
    });
    await waitDrawn(page, chip, `${name}-compact-chip`);
    await shoot(page, `${name}-compact-chip`);
    return (await ownShape(chip)).radius;
  } finally {
    await page.unroute(pattern, withOffer);
  }
}

// Send and stop (plan D4). Each corner reads "round" when its radius
// reaches half the button's height. Desktop: send alone is a circle; with
// text the menu arrow joins it into one pill, and the arrow opens the same
// menu by mouse and by keyboard. Phone: no arrow; a long press opens the menu
// and sends nothing. Stop, on a working task, is a circle.
export async function measureSend(page, { device, name, threadId, workingThreadId }) {
  const shapeOf = (locator) =>
    locator.evaluate((node) => {
      const box = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      const corner = (value) =>
        parseFloat(value) >= box.height / 2 ? "round" : `${Math.round(parseFloat(value))}px`;
      return {
        width: Math.round(box.width),
        height: Math.round(box.height),
        corners: [
          style.borderTopLeftRadius,
          style.borderTopRightRadius,
          style.borderBottomRightRadius,
          style.borderBottomLeftRadius,
        ].map(corner),
      };
    });
  const settled = (locator) =>
    locator.evaluate((node) =>
      Promise.all(node.getAnimations({ subtree: true }).map((run) => run.finished)),
    );
  // Desktop closes the menu with Escape; a phone closes its drawer with a
  // tap on the dimmed backdrop, as a person does.
  const menuItems = async () => {
    const items = page.getByRole("menuitem");
    await items.first().waitFor({ timeout: 10_000 });
    const names = (await items.allInnerTexts()).map((text) => text.trim());
    if (device === "desktop") {
      await page.keyboard.press("Escape");
    } else {
      await page
        .locator('[data-persistent-drawer-backdrop][data-state="open"]')
        .click({ position: { x: 20, y: 20 } });
    }
    await items.first().waitFor({ state: "detached", timeout: 10_000 });
    return names;
  };
  const submit = page.locator("[data-promptbox-submit-action]:visible").first();
  const editor = page.locator("[data-promptbox-editor-content] .ProseMirror").first();
  const empty = await shapeOf(submit);
  await editor.click();
  await page.keyboard.type("Round");
  let withText;
  let menu;
  if (device === "desktop") {
    const group = page.locator("[data-promptbox-send-menu]").first();
    const options = group.getByRole("button", { name: "Send options", exact: true });
    await options.waitFor({ timeout: 10_000 });
    await settled(group);
    await shoot(page, `${name}-send-pill`);
    withText = {
      group: await shapeOf(group),
      submit: (await shapeOf(submit)).corners,
      options: (await shapeOf(options)).corners,
    };
    await options.click();
    const mouse = await menuItems();
    await options.focus();
    await page.keyboard.press("Enter");
    const keyboard = await menuItems();
    menu = { mouse, keyboard };
  } else {
    withText = {
      submit: await shapeOf(submit),
      options: await page.getByRole("button", { name: "Send options", exact: true }).count(),
    };
    const box = await submit.boundingBox();
    const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    // The session stays attached: detaching it turns the page's touch
    // emulation off, and the phone would be measured with a mouse.
    const touch = await page.context().newCDPSession(page);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
    await page.waitForTimeout(1_000);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await shoot(page, `${name}-send-long-press`);
    const items = await menuItems();
    await page.waitForTimeout(500);
    menu = { longPress: items.length > 0, kept: (await editor.innerText()).trim() };
    if (!(await page.evaluate(() => matchMedia("(pointer: coarse)").matches))) {
      throw new Error("the long press left the phone without its touch pointer");
    }
  }
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Backspace");
  await blurActive(page);

  await page.goto(`${server.url}/projects/${projects.alpha}/threads/${workingThreadId}`);
  const stop = page.getByRole("button", { name: "Stop run", exact: true }).first();
  await waitDrawn(page, stop, `${name}-stop`);
  await shoot(page, `${name}-stop`);
  const stopShape = await shapeOf(stop);
  await page.goto(`${server.url}/projects/${projects.alpha}/threads/${threadId}`);
  await waitDrawn(page, page.locator(`${ANSWER} h2`).first(), `${name}-after-send`);
  return { empty, withText, menu, stop: stopShape };
}

export async function measurePluginDialog(page, { name, botId }) {
  await page.goto(`${server.url}/plugins/${BOTS}/bots/${botId}`);
  const remove = page.getByRole("button", { name: "Remove bot", exact: true });
  await waitDrawn(page, remove, `${name}-bot-page`);
  // The project for a new chat: a native select, which takes a field's shape.
  const select = await ownShape(page.locator("#bot-new-chat-project"));
  await remove.click();
  const dialog = page.getByRole("dialog", { name: "Remove bot", exact: true });
  await dialog.waitFor({ timeout: 10_000 });
  await shoot(page, `${name}-bot-dialog`);
  const shape = await ownShape(dialog);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 10_000 });
  return { dialog: shape, select };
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
  // A bot's row in the sidebar is 1ma's own code beside bb's task rows.
  const botRow = (await ownShape(page.locator("[data-1ma-bot-row] > button").first())).radius;
  const rowShape = {
    link: (await ownShape(threadLink(page, threadId))).radius,
    row: (
      await ownShape(
        threadLink(page, threadId).locator("xpath=ancestor::*[@data-sidebar-rename-row][1]"),
      )
    ).radius,
  };
  const glyph = (id, label) =>
    threadLink(page, id)
      .locator("xpath=ancestor::*[.//*[@data-sidebar-thread-trailing]][1]")
      .locator(`[data-sidebar-thread-trailing] [aria-label="${label}"]`)
      .first();
  const working = glyph(statusThreads.working, "Task working");
  await working.waitFor({ timeout: 30_000 });
  const waiting = glyph(statusThreads.input, "Task needs user input");
  await waiting.waitFor({ timeout: 30_000 });
  const done = glyph(statusThreads.done, "Unread task succeeded");
  await done.waitFor({ timeout: 30_000 });
  const status = {
    working: await working.evaluate((n) => getComputedStyle(n).color),
    input: await waiting.evaluate((n) => getComputedStyle(n).color),
    done: await done.evaluate((n) => {
      const style = getComputedStyle(n);
      return { color: style.backgroundColor, width: style.width, height: style.height };
    }),
  };

  // The project's header. "Show N more" under it takes the same step
  // (`text-xs`), so the header's size is the one that row draws at.
  const projectHeader = await fontSize(page.getByText("Alpha", { exact: true }).first());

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
  await blurActive(page);
  const outlineButton = await ownShape(cancel);
  const outlineLine = await lineOf(cancel);
  const fillButton = await ownShape(remove);
  // Pressed: the pointer goes down on the button and comes up elsewhere, so
  // nothing is clicked.
  const pressed = async (button) => {
    await button.hover();
    await page.mouse.down();
    const shape = await ownShape(button);
    const line = await lineOf(button);
    await title.hover();
    await page.mouse.up();
    return { shadow: shape.shadow, line };
  };
  const outlinePress = await pressed(cancel);
  const fillPressed = (await pressed(remove)).shadow;
  // Disabled: no outline button of these pages is disabled on its own, so
  // the state is set on the node and taken back.
  await cancel.evaluate((node) => {
    node.disabled = true;
  });
  const outlineDisabled = { shadow: (await ownShape(cancel)).shadow, line: await lineOf(cancel) };
  await cancel.evaluate((node) => {
    node.disabled = false;
  });
  await page.keyboard.press("Escape");
  await title.waitFor({ state: "detached", timeout: 10_000 });

  await page.goto(`${server.url}/settings`);
  const section = page.locator("section[data-settings-anchor] h2").first();
  await waitDrawn(page, section, `${name}-settings`);
  const label = page.locator("[data-control-placement] > div:first-child p:first-child").first();
  await shoot(page, `${name}-settings`);
  const settingsGroup = (await shapeOf(page.locator("[data-control-placement]").first())).radius;
  // A text field and a dropdown trigger of the General page.
  const field = page.getByRole("textbox", { name: "New branch prefix", exact: true });
  const trigger = page.getByRole("button", {
    name: "Default task followup behavior",
    exact: true,
  });
  await waitEnabled(page, field);
  await waitEnabled(page, trigger);
  const input = await ownShape(field);
  const selectTrigger = { ...(await ownShape(trigger)), line: await lineOf(trigger) };
  const help = await quietness(
    page.locator("[data-control-placement] > div:first-child > div + p").first(),
  );
  const settingsTitle = await fontSize(section);
  const settingsLabel = {
    size: await fontSize(label),
    weight: await label.evaluate((n) => getComputedStyle(n).fontWeight),
  };

  // The badge of the marketplaces every server starts with.
  await page.goto(`${server.url}/settings/marketplaces`);
  const official = page.getByText("Official", { exact: true }).first();
  await waitDrawn(page, official, `${name}-marketplaces`);
  await shoot(page, `${name}-marketplaces`);
  const badge = await ownShape(official);

  // A 28px field with small text: the path typed by hand when adding a
  // project. Phones grow it to the height of an ordinary field.
  await page.goto(`${server.url}/settings/projects`);
  const add = page.getByRole("button", { name: "Add a project", exact: true });
  await waitDrawn(page, add, `${name}-projects`);
  await waitEnabled(page, add);
  await add.click();
  const pathDialog = page.getByRole("dialog", { name: "Add project", exact: true });
  const edit = pathDialog.getByRole("button", { name: "Edit path", exact: true });
  await waitDrawn(page, edit, `${name}-add-project`);
  await waitEnabled(page, edit);
  await edit.click();
  const pathField = pathDialog.getByRole("textbox", { name: "Project path", exact: true });
  await waitDrawn(page, pathField, `${name}-project-path`);
  await shoot(page, `${name}-project-path`);
  const compactField = await pathField.evaluate((node) => {
    const style = getComputedStyle(node);
    return { height: style.height, radius: style.borderTopLeftRadius };
  });
  // The first Escape leaves the field, the second closes the dialog.
  await pathField.press("Escape");
  await page.keyboard.press("Escape");
  await pathDialog.waitFor({ state: "detached", timeout: 10_000 });
  return {
    sidebarRow,
    projectHeader,
    status,
    menuItem,
    menu,
    dialogTitle,
    shapes: {
      row: rowShape,
      botRow,
      menuItem: menuItemRadius,
      dialog,
      outlineButton,
      outlinePressed: outlinePress.shadow,
      outlineLine: { rest: outlineLine, pressed: outlinePress.line },
      outlineDisabled,
      fillButton,
      fillPressed,
      tooltip,
      settingsGroup,
      help,
      input,
      selectTrigger,
      badge,
      compactField,
    },
    settingsTitle,
    settingsLabel,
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
