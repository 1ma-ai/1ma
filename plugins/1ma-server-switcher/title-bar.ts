export type Place = { left: number; top: number };

// Host chrome checked against bb desktop-v0.52.0. Both app and section sidebars use a reserve row.
const sidebarSelector = '[data-side="left"][data-state]';
const panelSelector = '[data-sidebar="panel"]';
const triggerSelector = '[data-sidebar="trigger"]';
const rowSelector = '[data-testid$="-sidebar-top-reserve-row"]';
const slotSelector = "[data-sidebar-header-slot]";
const pluginMountSelector = ":scope > [data-bb-plugin-root]";
const framedSelector = "[data-framed]";
const historySelectors = ['button[aria-label="Go back"]', 'button[aria-label="Go forward"]'];
const anchors = [sidebarSelector, panelSelector, triggerSelector, rowSelector].join(",");
const content = '[data-sidebar="content"], main';
const gap = 10;
// Enough beside a button when the row is short: its icon stands 6px inside it.
const tightGap = 2;

function findPlace(box: HTMLElement, tracked: Set<Element>): Place | null {
  const sidebar = document.querySelector(sidebarSelector);
  const panel = sidebar?.querySelector(panelSelector);
  const trigger = Array.from(document.querySelectorAll(triggerSelector)).find((candidate) => {
    if (candidate.closest(content)) return false;
    tracked.add(candidate);
    return candidate.getBoundingClientRect().width > 0;
  });
  if (sidebar) tracked.add(sidebar);
  if (panel) tracked.add(panel);
  if (!trigger || !panel || sidebar?.getAttribute("data-state") !== "expanded") return null;

  const toggle = trigger.getBoundingClientRect();
  const top = toggle.top + toggle.height / 2;
  const size = box.getBoundingClientRect();
  if (toggle.right + gap + size.width + gap > panel.getBoundingClientRect().right) return null;
  if (sidebar.closest(framedSelector)) return { left: toggle.right + gap, top };

  const row = Array.from(panel.querySelectorAll(rowSelector)).find((candidate) => {
    if (candidate.closest(content)) return false;
    tracked.add(candidate);
    return !candidate.closest("[hidden]") && candidate.getBoundingClientRect().height > 0;
  });
  if (!row) return null;

  const obstacles: Array<{ rect: DOMRect; space: number }> = [];
  function avoid(element: Element, space: number) {
    tracked.add(element);
    const rect = element.getBoundingClientRect();
    if (
      rect.width > 0 &&
      rect.height > 0 &&
      rect.right > toggle.right &&
      rect.top < top + size.height / 2 &&
      rect.bottom > top - size.height / 2
    ) {
      obstacles.push({ rect, space });
    }
  }
  for (const selector of historySelectors) {
    // A provider can render similarly labelled controls inside its own slot.
    const button = Array.from(row.querySelectorAll(selector)).find(
      (item) => !item.closest(slotSelector),
    );
    if (!button) return null;
    avoid(button, tightGap);
  }
  const slot = row.querySelector(slotSelector);
  if (slot) {
    const contentRoot = slot.querySelector(pluginMountSelector) ?? slot;
    if (contentRoot.hasChildNodes()) avoid(slot, gap);
  }
  const left = [toggle.right + gap, toggle.right + tightGap].find((start) =>
    obstacles.every(({ rect, space }) => start + size.width + space <= rect.left),
  );
  return left === undefined ? null : { left, top };
}

export function observeTitleBar(box: HTMLElement, place: (next: Place | null) => void) {
  let tracked = new Set<Element>();
  let frame = 0;
  const resize = new ResizeObserver(schedule);
  resize.observe(box);

  function measure() {
    const next = new Set<Element>();
    const location = findPlace(box, next);
    for (const element of tracked) {
      if (!next.has(element)) resize.unobserve(element);
    }
    for (const element of next) {
      if (!tracked.has(element)) resize.observe(element);
    }
    tracked = next;
    place(location);
  }

  function schedule() {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      measure();
    });
  }

  function affectsChrome(target: Element) {
    if (target.closest(rowSelector)) return true;
    for (const element of tracked) {
      if (target.contains(element)) return true;
    }
    return false;
  }

  function changesChrome({ type, target, addedNodes, removedNodes }: MutationRecord) {
    if (!(target instanceof Element) || target.closest(content) || box.contains(target))
      return false;
    if (type === "attributes") return affectsChrome(target) || target.matches(anchors);
    if (target.closest(rowSelector)) return true;
    return [...addedNodes, ...removedNodes].some(
      (node) => node instanceof Element && (node.matches(anchors) || node.querySelector(anchors)),
    );
  }
  const mutations = new MutationObserver((records) => {
    if (records.some(changesChrome)) schedule();
  });
  mutations.observe(document.body, {
    attributes: true,
    attributeFilter: [
      "data-state",
      "data-framed",
      "data-sidebar",
      "data-side",
      "data-testid",
      "data-sidebar-header-slot",
      "aria-label",
      "hidden",
      "class",
      "style",
    ],
    childList: true,
    subtree: true,
  });
  function transition(event: Event) {
    if (event.target instanceof Element && affectsChrome(event.target)) schedule();
  }
  document.addEventListener("transitionend", transition, true);
  window.addEventListener("resize", schedule);
  measure();
  return () => {
    mutations.disconnect();
    resize.disconnect();
    document.removeEventListener("transitionend", transition, true);
    window.removeEventListener("resize", schedule);
    if (frame) window.cancelAnimationFrame(frame);
  };
}
