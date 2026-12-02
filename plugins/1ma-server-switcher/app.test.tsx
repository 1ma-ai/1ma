// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const servers = ["Mac", "Linux"].map((name, index) => ({
  id: String(index),
  name,
  origin: "https://example.test",
  kind: "custom" as const,
  active: index === 0,
}));

function serversOption(count = 2) {
  const switchTo = vi.fn();
  return {
    switchTo,
    options: { servers: { status: "ready" as const, servers: servers.slice(0, count), switchTo } },
  };
}

function expectNoConnectingText() {
  expect(document.body.textContent).not.toMatch(/connecting/i);
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(document, "elementsFromPoint");
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountDesktop() {
  const app = await loadPluginApp(() => import("./app"));
  expect(app.experimentalSidebarFooterItems).toEqual([]);
  const { switchTo, options } = serversOption();
  renderSlot(app.appOverlays[0]!, {}, options);
  return switchTo;
}

// Lets the measurements queued by mounting finish, so a later change is the
// only thing that can move the switcher.
async function settle() {
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
}

function frame() {
  return screen.getByRole("group", { hidden: true }).parentElement!;
}

async function loadPhone() {
  const app = await loadPluginApp(() => import("./app"));
  expect(app.appOverlays).toEqual([]);
  return app.experimentalSidebarFooterItems;
}

// A clipped control (a thread row scrolled up out of the list) has a box but
// cannot be hit, as in a browser.
function panelControl(x: number, y: number, clipped = false) {
  const control = document.createElement("button");
  control.dataset.rect = JSON.stringify({ x, y, width: 28, height: 28 });
  if (clipped) control.dataset.clipped = "";
  document.querySelector('[data-sidebar="panel"]')!.append(control);
}

function hitTest(x: number, y: number): Element[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-rect]")).filter((item) => {
    const { x: left, y: top, width, height } = JSON.parse(item.dataset.rect!);
    const inside = x >= left && x <= left + width && y >= top && y <= top + height;
    return inside && item.dataset.clipped === undefined;
  });
}

const resizeObservers: Array<() => void> = [];
class FakeResizeObserver {
  constructor(callback: () => void) {
    resizeObservers.push(callback);
  }
  observe() {}
  disconnect() {}
}

describe("desktop", () => {
  let panelRight = 320;
  let triggerX = 140;
  beforeEach(() => {
    vi.stubGlobal("bbDesktop", {});
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0));
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
    resizeObservers.length = 0;
    Object.defineProperty(document, "elementsFromPoint", { configurable: true, value: hitTest });
    panelRight = 320;
    triggerX = 140;
    document.body.innerHTML =
      '<div data-side="left" data-state="expanded"><div data-sidebar="panel"></div></div>' +
      '<div><button data-sidebar="trigger"></button></div>';
    // Text is 10px a character, so the switcher grows with its labels.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset.sidebar === "trigger") {
          return DOMRect.fromRect({ x: triggerX, y: 8, width: 28, height: 28 });
        }
        if (this.dataset.sidebar === "panel") return DOMRect.fromRect({ width: panelRight });
        if (this.dataset.rect) return DOMRect.fromRect(JSON.parse(this.dataset.rect));
        return DOMRect.fromRect({ width: (this.textContent ?? "").length * 10 });
      },
    );
  });

  it("sits right after the sidebar button while the thread list is open", async () => {
    await mountDesktop();
    expect(frame().style.visibility).toBe("");
    expect(frame().style.left).toBe("178px");
    expect(frame().style.top).toBe("22px");
  });

  it("switches in one tap and lights the chosen server without text", async () => {
    const switchTo = await mountDesktop();
    expect(screen.getByRole("button", { name: "Mac", pressed: true })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Linux" }));
    expect(switchTo.mock.calls).toEqual([["1"]]);
    expect(screen.getByRole("button", { name: "Linux", pressed: true })).toBeDefined();
    expect(screen.getByRole("button", { name: "Mac", pressed: false })).toBeDefined();
    expectNoConnectingText();
  });

  it("hides while the thread list is collapsed and returns when it opens", async () => {
    document.querySelector('[data-side="left"]')!.setAttribute("data-state", "collapsed");
    await mountDesktop();
    expect(frame().style.visibility).toBe("hidden");
    expect(frame().hasAttribute("inert")).toBe(true);
    document.querySelector('[data-side="left"]')!.setAttribute("data-state", "expanded");
    await waitFor(() => expect(frame().style.visibility).toBe(""));
  });

  it("hides when the open thread list is too narrow to hold it", async () => {
    panelRight = 250;
    await mountDesktop();
    expect(frame().style.visibility).toBe("hidden");
  });

  it("follows the sidebar button when a class change moves it", async () => {
    await mountDesktop();
    await settle();
    triggerX = 160;
    document.querySelector('[data-side="left"]')!.setAttribute("class", "full-screen-left");
    await waitFor(() => expect(frame().style.left).toBe("198px"));
  });

  it("hides when a renamed server no longer fits", async () => {
    await mountDesktop();
    await settle();
    screen.getByRole("button", { name: "Mac" }).firstChild!.nodeValue = "Build server Europe";
    for (const resized of resizeObservers) resized();
    await waitFor(() => expect(frame().style.visibility).toBe("hidden"));
  });

  it("keeps clear of Back and Forward in the same row", async () => {
    panelControl(150, 300);
    await mountDesktop();
    await settle();
    expect(frame().style.visibility).toBe("");
    panelControl(230, 8);
    await waitFor(() => expect(frame().style.visibility).toBe("hidden"));
  });

  it("ignores thread rows scrolled up under the title bar", async () => {
    panelControl(230, 8, true);
    await mountDesktop();
    await settle();
    expect(frame().style.visibility).toBe("");
  });

  it("does not read every thread row while a reply streams", async () => {
    for (let row = 0; row < 20; row += 1) panelControl(280, 60 + row * 30);
    const rowReads = () =>
      vi
        .mocked(HTMLElement.prototype.getBoundingClientRect)
        .mock.contexts.filter((item) => (item as HTMLElement).dataset.rect !== undefined).length;
    await mountDesktop();
    const reply = document.createElement("p");
    document.body.append(reply);
    for (let token = 0; token < 10; token += 1) {
      reply.append(`token ${token} `);
      await settle();
    }
    expect(frame().style.visibility).toBe("");
    expect(rowReads()).toBe(0);
  });

  it("undoes the highlight when the app cannot switch", async () => {
    const switchTo = await mountDesktop();
    switchTo.mockImplementationOnce(() => {
      throw new Error("disconnected");
    });
    fireEvent.click(screen.getByRole("button", { name: "Linux" }));
    expect(screen.getByRole("button", { name: "Mac", pressed: true })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Linux" }));
    expect(switchTo.mock.calls).toEqual([["1"], ["1"]]);
  });
});

it("adds nothing in a plain browser tab, which cannot switch", async () => {
  const app = await loadPluginApp(() => import("./app"));
  expect(app.appOverlays).toEqual([]);
  expect(app.experimentalSidebarFooterItems).toEqual([]);
});

describe("phone", () => {
  beforeEach(() => {
    vi.stubGlobal("bb", { native: {} });
  });

  it("adds one icon to the sidebar footer", async () => {
    const items = await loadPhone();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "disclosure", icon: "ComputerCloud" });
  });

  it("lists the servers, ticks the current one and switches on tap", async () => {
    const [item] = await loadPhone();
    if (item?.kind !== "disclosure") throw new Error("expected a disclosure");
    const { switchTo, options } = serversOption();
    renderSlot(item, { dismiss: vi.fn() }, options);
    expect(screen.getByRole("button", { name: "Mac", pressed: true })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Linux" }));
    expect(switchTo.mock.calls).toEqual([["1"]]);
    expect(screen.getByRole("button", { name: "Linux", pressed: true })).toBeDefined();
    expectNoConnectingText();
  });

  it("explains itself when there is nothing to switch to", async () => {
    const [item] = await loadPhone();
    if (item?.kind !== "disclosure") throw new Error("expected a disclosure");
    renderSlot(item, { dismiss: vi.fn() }, { servers: null });
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();
    renderSlot(item, { dismiss: vi.fn() }, serversOption(1).options);
    expect(screen.queryByRole("button")).toBeNull();
  });
});
