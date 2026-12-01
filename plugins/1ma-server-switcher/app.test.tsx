// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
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

function frame() {
  return screen.getByRole("group", { hidden: true }).parentElement!;
}

async function loadPhone() {
  const app = await loadPluginApp(() => import("./app"));
  expect(app.appOverlays).toEqual([]);
  return app.experimentalSidebarFooterItems;
}

describe("desktop", () => {
  let panelRight = 320;
  beforeEach(() => {
    vi.stubGlobal("bbDesktop", {});
    vi.stubGlobal("requestAnimationFrame", (callback: () => void) => setTimeout(callback, 0));
    panelRight = 320;
    document.body.innerHTML =
      '<div data-side="left" data-state="expanded"><div data-sidebar="panel"></div></div>' +
      '<div><button data-sidebar="trigger"></button></div>';
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        if (this.dataset.sidebar === "trigger") {
          return DOMRect.fromRect({ x: 140, y: 8, width: 28, height: 28 });
        }
        if (this.dataset.sidebar === "panel") return DOMRect.fromRect({ width: panelRight });
        return DOMRect.fromRect({ width: 100 });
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

describe("phone", () => {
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
