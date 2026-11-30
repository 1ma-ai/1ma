// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { appOverlays } = await loadPluginApp(() => import("./app"));
const registration = appOverlays[0]!;
const choices = ["Mac", "Linux", "Staging"].map((name, index) => ({
  id: String(index),
  name,
  origin: "https://example.test",
  kind: "custom" as const,
  active: index === 0,
}));

let availableWidth = 320;
let resize: () => void;
beforeEach(() => {
  document.body.innerHTML =
    '<header><button data-sidebar="trigger"></button></header><footer data-sidebar="footer"><div data-sidebar="menu"></div></footer>';
  availableWidth = 320;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return DOMRect.fromRect({
        width: this.getAttribute("role") === "group" ? 150 : availableWidth,
      });
    },
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resize = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function openSidebar() {
  const footer = document.createElement("footer");
  footer.dataset.sidebar = "footer";
  document.body.append(footer);
  return footer;
}

function mount(count = 2) {
  const switchTo = vi.fn();
  const view = renderSlot(
    registration,
    {},
    {
      servers: { status: "ready", servers: choices.slice(0, count), switchTo },
    },
  );
  return { switchTo, view };
}
it("marks only the current server as pressed", () => {
  mount();
  expect(screen.getByRole("button", { name: "Mac", pressed: true })).toBeDefined();
  expect(screen.getByRole("button", { name: "Linux", pressed: false })).toBeDefined();
});
it("switches to the selected id", () => {
  const { switchTo } = mount();
  fireEvent.click(screen.getByRole("button", { name: "Linux" }));
  expect(switchTo.mock.calls).toEqual([["1"]]);
});
it("ignores the active server", () => {
  const { switchTo } = mount();
  fireEvent.click(screen.getByRole("button", { name: "Mac" }));
  expect(switchTo).not.toHaveBeenCalled();
});
it("hides when only one server or no shell is available", () => {
  const { view } = mount();
  expect(screen.getByRole("group")).toBeDefined();
  view.unmount();
  mount(1);
  renderSlot(registration, {}, { servers: null });
  expect(screen.queryByRole("group")).toBeNull();
  expect(screen.queryByRole("combobox")).toBeNull();
});
it("uses a dropdown only while three segments overflow", () => {
  const { switchTo } = mount(3);
  expect(screen.getByRole("button", { name: "Staging" })).toBeDefined();
  availableWidth = 100;
  act(() => resize());
  expect(screen.queryByRole("group")).toBeNull();
  expect(screen.getByRole("combobox")).toBeDefined();
  availableWidth = 320;
  act(() => resize());
  expect(screen.getByRole("group")).toBeDefined();
  availableWidth = 100;
  act(() => resize());
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "2" } });
  expect(switchTo).toHaveBeenCalledWith("2");
});
it.each([true, false])(
  "mounts below the footer actions and leaves the title bar free (desktop=%s)",
  (desktop) => {
    if (desktop) vi.stubGlobal("bbDesktop", {});
    mount();
    const header = document.querySelector("header")!;
    expect(Array.from(header.children)).toEqual([header.querySelector('[data-sidebar="trigger"]')]);
    const footer = document.querySelector("footer")!;
    const control = within(footer).getByRole("button", { name: "Linux" });
    expect(
      footer.querySelector('[data-sidebar="menu"]')?.nextElementSibling?.contains(control),
    ).toBe(true);
  },
);
it("attaches when the mobile sidebar opens and follows a replacement footer", async () => {
  document.querySelector("footer")?.remove();
  mount();
  expect(screen.queryByRole("group")).toBeNull();
  const first = openSidebar();
  expect(await within(first).findByRole("button", { name: "Mac" })).toBeDefined();
  first.remove();
  expect(await within(openSidebar()).findByRole("button", { name: "Mac" })).toBeDefined();
});
it("allows a retry when the shell fails to switch", () => {
  const { switchTo } = mount();
  switchTo.mockImplementationOnce(() => {
    throw new Error("disconnected");
  });
  const linux = screen.getByRole("button", { name: "Linux" });
  fireEvent.click(linux);
  expect(screen.getByRole("status").textContent).toMatch(/try again/i);
  fireEvent.click(linux);
  expect(switchTo.mock.calls).toEqual([["1"], ["1"]]);
});
