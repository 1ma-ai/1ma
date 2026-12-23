import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { requireEnv } from "../lib/servers.mjs";
import { SIDEBAR, screenshotDir, server } from "./harness.mjs";

// Playwright is installed by the workflow outside the repository, so the
// lockfile and the plugins stay free of a browser dependency.
const { chromium } = createRequire(path.join(requireEnv("E2E_PLAYWRIGHT_DIR"), "noop.js"))(
  "playwright",
);

export const VIEWPORT = { width: 1440, height: 900 };
const PROVIDER_KEY = `${SIDEBAR}/thread-list`;
const PROVIDER_PREFERENCE = "sidebar.threadListProvider";

const preferences = async () => (await server.api("GET", "/preferences/ui")).preferences ?? {};

async function setPreference(name, value) {
  const current = (await preferences())[name];
  await server.api("PUT", `/preferences/ui/${name}`, {
    expectedRevision: current?.revision ?? 0,
    value,
  });
}

// "top-list" (1ma's default) or "rail", the strip of icons.
export const selectNavigation = (name) =>
  setPreference("sidebar.navigationProvider", `navigation/${name}`);

// The copy keeps its list preferences in its own storage, so the grouping is
// set through its CLI; only the choice of the list itself is a UI preference.
export async function selectSidebar() {
  await setPreference(PROVIDER_PREFERENCE, PROVIDER_KEY);
  server.bb([SIDEBAR, "prefs", "set", "organizationMode", "project"]);
  return sidebarChoice();
}

// The list the UI shows and the grouping the copy keeps, as selectSidebar
// leaves them.
export async function sidebarChoice() {
  return {
    provider: (await preferences())[PROVIDER_PREFERENCE]?.value,
    mode: JSON.parse(server.bb([SIDEBAR, "prefs", "get", "organizationMode"])),
  };
}

// What the list keeps folded: bots by id, sections as `section:<id>`.
export const foldedBots = () => JSON.parse(server.bb([SIDEBAR, "prefs", "get", "collapsedBots"]));
export const setFoldedBots = (ids) =>
  server.bb([SIDEBAR, "prefs", "set", "collapsedBots", JSON.stringify(ids)]);

export async function launch() {
  mkdirSync(screenshotDir, { recursive: true });
  return chromium.launch();
}

// Where macOS draws the window's buttons in 1ma's Mac app; a browser has none.
export const MAC_WINDOW_BUTTONS = { x: 17, y: 15, width: 60, height: 14 };

// What 1ma's Mac app hands its page, with two servers to switch between.
// `enterFullScreen()` in the page does what the green window button does.
function macApp({ x, y }) {
  const nothing = () => () => {};
  let windowState = { isFullScreen: false };
  const windowListeners = new Set();
  window.enterFullScreen = () => {
    windowState = { isFullScreen: true };
    for (const tell of windowListeners) tell(windowState);
  };
  const info = {
    platform: "macos",
    version: "0.0.0",
    latestVersion: null,
    pendingVersion: null,
    updateAvailable: false,
    updateDownloaded: false,
    macosTrafficLightInset: x,
    macosTrafficLightTopInset: y,
  };
  const servers = [
    { id: "mac", name: "This Mac", kind: "local", active: false, status: "connected" },
    { id: "linux", name: "Linux", kind: "remote", active: true, status: "connected" },
  ];
  const known = {
    ...info,
    browser: new Proxy(
      {},
      { get: (_, name) => (String(name).startsWith("on") ? nothing : async () => []) },
    ),
    getInfo: async () => info,
    checkForUpdates: async () => info,
    getWindowState: async () => windowState,
    onWindowStateChange: (tell) => {
      windowListeners.add(tell);
      return () => windowListeners.delete(tell);
    },
    getServerChoices: async () => servers,
    listServerChoices: async () => servers,
    getServerList: async () => ({ servers, connectServersSkipReason: null }),
  };
  window.bbDesktop = known;
  for (const name of [
    "onAppCommand",
    "onChange",
    "onCloseWindowRequest",
    "onOpenNewTab",
    "onServerChoicesChange",
    "onServerListChange",
    "onZoomChange",
  ]) {
    known[name] = nothing;
  }
  for (const name of [
    "focusWindow",
    "selectServer",
    "setAttentionThreads",
    "setSplitNavigationEnabled",
    "setTheme",
  ]) {
    known[name] = () => {};
  }
}

export async function openApp(browser, theme, { inMacApp = false } = {}) {
  const context = await browser.newContext({ viewport: VIEWPORT, colorScheme: theme });
  if (inMacApp) await context.addInitScript(macApp, MAC_WINDOW_BUTTONS);
  const page = await context.newPage();
  const problems = [];
  page.on("pageerror", (error) => problems.push(error.message));
  await page.goto(server.url);
  // A fresh server starts with the first-run setup in front of the app.
  await page
    .getByRole("button", { name: "Skip setup" })
    .click({ timeout: 20_000 })
    .catch(() => {});
  return { context, page, problems };
}

export const threadLink = (page, threadId) =>
  page.locator(`a[data-sidebar-thread-id="${threadId}"]`);

// Bots start expanded, like bb's parent threads; a collapsed one opens here.
export async function expandBot(page, botName, label = `Expand ${botName} tasks`) {
  const name = page.locator("[data-1ma-bot-row] .bb-thread-title", { hasText: botName });
  await name.waitFor({ timeout: 30_000 });
  const expand = page.getByRole("button", { name: label, exact: true });
  if ((await expand.count()) > 0) await expand.click();
}

export const boxOf = async (locator) => {
  const box = await locator.first().boundingBox();
  if (box === null) throw new Error(`not drawn: ${locator}`);
  return box;
};

// What makes a parent row look like bb's: where its chevron sits after the
// title, the chevron's size, the children's indent and the guide line's place.
export async function parentRowGeometry(page, { row, title, chevron, child }) {
  const [rowBox, titleBox, chevronBox, childBox] = await Promise.all(
    [row, title, chevron, child].map(boxOf),
  );
  const childPadding = await child
    .first()
    .evaluate((link) => getComputedStyle(link.closest("[data-sidebar-rename-row]")).paddingLeft);
  // The child's branch into its parent's line, as bb draws it: a child row
  // starts right of the line and hangs from it.
  const guide = await child.first().evaluate((link) => {
    const row = link.closest(".bb-sidebar-hover-actions-row");
    const branch = row?.querySelector(":scope > [data-sidebar-tree-branch]");
    if (!branch) return null;
    const { left, width } = branch.getBoundingClientRect();
    return Math.round(left - row.getBoundingClientRect().left) + "/" + Math.round(width);
  });
  const background = await row
    .first()
    .evaluate((element) => getComputedStyle(element).backgroundColor);
  return {
    background,
    chevronAfterTitle: Math.round(chevronBox.x - (titleBox.x + titleBox.width)),
    chevronSize: [Math.round(chevronBox.width), Math.round(chevronBox.height)],
    childIndent: Math.round(childBox.x - rowBox.x),
    childPadding,
    guide,
  };
}

// Where the page's own title starts in its header row.
export const pageTitleLeft = (page) =>
  page
    .locator("header:visible")
    .first()
    .evaluate((header) => {
      const texts = document.createTreeWalker(header, NodeFilter.SHOW_TEXT);
      const lefts = [];
      while (texts.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(texts.currentNode);
        const { left, width } = range.getBoundingClientRect();
        if (width > 1) lefts.push(left);
      }
      return Math.min(...lefts);
    });

export const iconOf = (button) =>
  button.first().evaluate((element) => element.querySelector("svg")?.outerHTML ?? null);

export const fontOf = (locator) =>
  locator.first().evaluate((node) => getComputedStyle(node).fontFamily);

export const screenshot = (page, name) =>
  page.screenshot({ path: path.join(screenshotDir, `${name}.png`) });

export async function waitDrawn(page, locator, label) {
  try {
    await locator.waitFor({ timeout: 60_000 });
  } catch (error) {
    await screenshot(page, `failed-${label}`);
    const text = await page.locator("body").innerText();
    throw new Error(`${label}: ${error.message}\npage text: ${text.slice(0, 2000)}`, {
      cause: error,
    });
  }
}

const topOf = async (locator) => {
  const box = await locator.first().boundingBox();
  if (box === null) throw new Error(`not drawn: ${locator}`);
  return box.y;
};

// The sidebar draws groups as a flat column: a header, then its rows. A row
// belongs to the last header drawn above it.
export async function groupsOf(page, headers, threadIds) {
  const tops = Object.fromEntries(
    await Promise.all(
      headers.map(async (name) => [name, await topOf(page.getByText(name, { exact: true }))]),
    ),
  );
  const rows = await Promise.all(
    threadIds.map(async (id) => [id, await topOf(threadLink(page, id))]),
  );
  const ordered = Object.entries(tops).toSorted(([, a], [, b]) => a - b);
  return {
    order: ordered.map(([name]) => name),
    groupOf: Object.fromEntries(
      rows.map(([id, top]) => [
        id,
        ordered.findLast(([, headerTop]) => headerTop < top)?.[0] ?? null,
      ]),
    ),
  };
}

// Space between a group header and the last row drawn above it: a thread
// row, or the bots block's "N hidden" line.
export async function gapAbove(page, header) {
  const top = await topOf(page.getByText(header, { exact: true }));
  const bottoms = await page
    .locator("[data-sidebar-thread-id], [data-sidebar-show-more-threads], [data-1ma-hidden-bots]")
    .evaluateAll((rows) => rows.map((row) => row.getBoundingClientRect().bottom));
  const above = bottoms.filter((bottom) => bottom <= top);
  if (above.length === 0) throw new Error(`no task row above ${header}`);
  return top - Math.max(...above);
}

// One screen pixel as [r, g, b]. A one-pixel PNG row is its filter byte and
// the pixel itself: every PNG filter predicts zero for the first pixel of the
// first row, so the bytes are the colour as they are.
export async function pixelAt(page, x, y) {
  const png = await page.screenshot({ clip: { x, y, width: 1, height: 1 } });
  const data = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("ascii", at + 4, at + 8) === "IDAT") {
      data.push(png.subarray(at + 8, at + 8 + length));
    }
    at += 12 + length;
  }
  const [, r, g, b] = inflateSync(Buffer.concat(data));
  return [r, g, b];
}
