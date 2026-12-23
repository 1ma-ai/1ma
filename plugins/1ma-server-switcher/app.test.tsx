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

const pointHits = vi.fn<(x: number, y: number) => Element[]>();

function host(selector: string) {
  const element = document.querySelector<HTMLElement>(selector);
  if (!element) throw new Error(`Missing host fixture ${selector}`);
  return element;
}

function setRect(element: HTMLElement, x: number, y: number, width = 28, height = 28) {
  element.dataset.rect = JSON.stringify({ x, y, width, height });
}

function plainHeader() {
  host("[data-framed]").removeAttribute("data-framed");
  const row = host('[data-testid="app-sidebar-top-reserve-row"]');
  setRect(row, 0, 0, 320, 44);
  row.innerHTML =
    '<div><button aria-label="Go back" aria-disabled="true"></button><button aria-label="Go forward"></button></div>';
  setRect(row.querySelector("button")!, 272, 8);
  setRect(row.querySelectorAll("button")[1]!, 300, 8);
  return row;
}

const resizeObservers: Array<() => void> = [];
class FakeResizeObserver {
  constructor(callback: () => void) {
    resizeObservers.push(callback);
  }
  observe() {}
  unobserve() {}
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
    Object.defineProperty(document, "elementsFromPoint", {
      configurable: true,
      value: pointHits.mockReset().mockReturnValue([]),
    });
    panelRight = 320;
    triggerX = 140;
    document.body.innerHTML =
      '<div data-testid="app-layout-root" data-framed><div data-side="left" data-state="expanded">' +
      '<div data-sidebar="panel"><div data-testid="app-sidebar-body">' +
      '<div data-testid="app-sidebar-top-reserve-row"></div><div data-sidebar="content"></div></div></div></div>' +
      '<div><button data-sidebar="trigger"></button></div><main></main></div>';
    // Text is 10px a character, so the switcher grows with its labels.
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset.sidebar === "trigger") {
          return DOMRect.fromRect({ x: triggerX, y: 8, width: 28, height: 28 });
        }
        if (this.dataset.sidebar === "panel") return DOMRect.fromRect({ width: panelRight });
        if (this.dataset.rect) return DOMRect.fromRect(JSON.parse(this.dataset.rect));
        return DOMRect.fromRect({ width: (this.textContent ?? "").length * 10, height: 24 });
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

  it.each(["clipped", "hit behind the overlay"])(
    "keeps both segments usable after a thread action scrolls under the title bar (%s)",
    async (kind) => {
      const list = host('[data-sidebar="content"]');
      const action = document.createElement("button");
      action.setAttribute("aria-label", "Go back");
      action.innerHTML = "<svg><path /></svg>";
      list.append(action);
      setRect(action, 230, 120);
      const switchTo = await mountDesktop();
      expect(screen.getByRole("button", { name: "Linux" })).toBeDefined();
      await settle();
      pointHits.mockClear();
      setRect(action, 230, 8);
      if (kind !== "clipped") {
        pointHits.mockImplementation((x) =>
          x >= 230 && x < 258 ? [frame(), action.querySelector("path")!, action] : [],
        );
      }
      fireEvent.scroll(list);
      fireEvent(window, new Event("resize"));
      await settle();
      expect(frame().style.visibility).toBe("");
      expect(frame().hasAttribute("inert")).toBe(false);
      expect(screen.getByRole("button", { name: "Mac", pressed: true })).toBeDefined();
      fireEvent.click(screen.getByRole("button", { name: "Linux" }));
      expect(switchTo.mock.calls).toEqual([["1"]]);
      expect(pointHits).not.toHaveBeenCalled();
    },
  );

  it("reserves the entire disabled history control and releases its space", async () => {
    const row = plainHeader();
    const back = row.querySelector("button")!;
    await mountDesktop();
    expect(frame().style.visibility).toBe("");
    // Its upper edge overlaps the switcher's lower half, below the centre line.
    setRect(back, 250, 30);
    back.className = "moved";
    await waitFor(() => expect(frame().style.visibility).toBe("hidden"));
    setRect(back, 272, 30);
    back.className = "";
    await waitFor(() => expect(frame().style.visibility).toBe(""));
  });

  // The buttons on both sides have their icons 6px inside them, so 2px is enough there.
  it("moves closer to the sidebar button before it hides from the history buttons", async () => {
    const back = plainHeader().querySelector("button")!;
    const move = (x: number) => {
      setRect(back, x, 8);
      back.className = `at-${x}`;
    };
    move(260);
    await mountDesktop();
    expect(frame().style.left).toBe("178px");
    move(259);
    await waitFor(() => expect(frame().style.left).toBe("170px"));
    expect(frame().style.visibility).toBe("");
    move(252);
    await settle();
    expect(frame().style.visibility).toBe("");
    move(251);
    await waitFor(() => expect(frame().style.visibility).toBe("hidden"));
  });

  it("reserves a populated provider slot only in the active sidebar header", async () => {
    const row = plainHeader();
    const hidden = row.cloneNode(true) as HTMLElement;
    hidden.hidden = true;
    setRect(hidden.querySelector("button")!, 230, 8);
    row.before(hidden);
    const slot = document.createElement("div");
    slot.setAttribute("data-sidebar-header-slot", "");
    setRect(slot, 196, 0, 68, 44);
    const mount = document.createElement("div");
    mount.setAttribute("data-bb-plugin-root", "");
    slot.append(mount);
    row.prepend(slot);
    await mountDesktop();
    expect(frame().style.visibility).toBe("");
    mount.append(document.createElement("input"));
    await waitFor(() => expect(frame().style.visibility).toBe("hidden"));
    hidden.hidden = false;
    row.hidden = true;
    hidden.dataset.testid = "settings-sidebar-top-reserve-row";
    await settle();
    expect(frame().style.visibility).toBe("hidden");
    setRect(hidden.querySelector("button")!, 272, 8);
    fireEvent(window, new Event("resize"));
    await waitFor(() => expect(frame().style.visibility).toBe(""));
  });

  // bb's own geometry without the framed title bar: the sidebar button sits at
  // the window's left edge and the Rail header slot fills the row after the rail.
  it("leaves the Rail's New thread row alone without the framed title bar", async () => {
    const row = plainHeader();
    triggerX = 10;
    const slot = document.createElement("div");
    slot.setAttribute("data-sidebar-header-slot", "");
    setRect(slot, 56, 0, 194, 44);
    const mount = document.createElement("div");
    mount.setAttribute("data-bb-plugin-root", "");
    slot.append(mount);
    row.prepend(slot);
    await mountDesktop();
    expect(frame().style.visibility).toBe("");
    expect(frame().style.left).toBe("48px");
    mount.append(document.createElement("button"));
    await waitFor(() => expect(frame().style.visibility).toBe("hidden"));
  });

  it("waits for recognizable history chrome when a non-framed header is replaced", async () => {
    const row = plainHeader();
    row.remove();
    await mountDesktop();
    expect(frame().style.visibility).toBe("hidden");
    host('[data-testid="app-sidebar-body"]').prepend(row);
    await waitFor(() => expect(frame().style.visibility).toBe(""));
    row.querySelector("button")!.setAttribute("aria-label", "Unknown");
    await waitFor(() => expect(frame().hasAttribute("inert")).toBe(true));
  });

  it("performs no layout reads for list updates or streamed reply mutations", async () => {
    const reply = host("main");
    const list = host('[data-sidebar="content"]');
    await mountDesktop();
    await settle();
    const reads = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    reads.mockClear();
    reply.append(document.createElement("p"));
    list.append(document.createElement("a"));
    list.className = "scrolled";
    fireEvent.transitionEnd(list);
    await settle();
    expect(reads).not.toHaveBeenCalled();
    expect(frame().style.visibility).toBe("");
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
