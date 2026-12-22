// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginSidebarThreadRowStatus } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { makePluginProject, makeSidebarThread } from "../model/fixtures.js";
import { resetPreferencesSyncForTest } from "../preferences/preferences-sync.js";
import { defaultPreferences } from "../../shared/preferences.js";

const app = await loadPluginApp(() => import("../../app"));
const registration = app.threadLists[0]!;
const scrollElement = document.createElement("div");

const RUNNING = "thr_8";
const UNREAD = "thr_10";
const OPEN = "thr_9";
// Twelve threads in project 1ma, newest first: one runs, one has an unread
// reply, and the open one sits past the first five.
const THREADS = [
  ...Array.from({ length: 12 }, (_, index) => {
    const time = 100 - index;
    const id = `thr_${index}`;
    return makeSidebarThread({
      id,
      projectId: "proj_1ma",
      title: `Thread ${index}`,
      createdAt: time,
      updatedAt: time,
      latestAttentionAt: time,
      lastReadAt: id === UNREAD ? 0 : time,
      ...(id === RUNNING && { status: "active", runtimeStatus: "active" }),
    } as Parameters<typeof makeSidebarThread>[0]);
  }),
  ...[0, 1].map((index) =>
    makeSidebarThread({
      id: `thr_web_${index}`,
      projectId: "proj_web",
      title: `Website ${index}`,
      createdAt: 50 - index,
      updatedAt: 50 - index,
      latestAttentionAt: 50 - index,
      lastReadAt: 50 - index,
    }),
  ),
];
const ALL_1MA = THREADS.slice(0, 12).map(({ id }) => id);

function render(
  options: {
    preferences?: Partial<ReturnType<typeof defaultPreferences>>;
    threads?: typeof THREADS;
    drafts?: string[];
    activeThreadId?: string;
    rowStatuses?: Record<string, PluginSidebarThreadRowStatus>;
  } = {},
) {
  return renderSlot(
    registration,
    {
      activeThreadId: options.activeThreadId ?? OPEN,
      activeProjectId: "proj_1ma",
      isCompactViewport: false,
      onNavigate: vi.fn(),
      experimental_scrollElement: scrollElement,
    },
    {
      sidebarThreads: {
        projects: [
          makePluginProject({ id: "proj_1ma", name: "1ma" }),
          makePluginProject({ id: "proj_web", name: "Website" }),
        ],
        sections: [],
        threads: options.threads ?? THREADS,
      },
      sidebarDraftThreadIds: options.drafts,
      sidebarRowStatuses: options.rowStatuses ?? {},
      rpc: {
        listPreferences: () => ({
          preferences: {
            ...defaultPreferences(),
            organizationMode: "project",
            ...options.preferences,
          },
        }),
        setPreference: (input: unknown) => input,
      },
    },
  );
}

const changed = (
  id: string,
  extra: Partial<Parameters<typeof makeSidebarThread>[0]>,
) =>
  THREADS.map((thread) =>
    thread.id === id
      ? makeSidebarThread({ ...thread, ...extra } as Parameters<
          typeof makeSidebarThread
        >[0])
      : thread,
  );

function shownIn1ma(): string[] {
  return Array.from(
    document.querySelectorAll("a[data-sidebar-thread-id]"),
    (link) => link.getAttribute("data-sidebar-thread-id")!,
  )
    .filter((id) => ALL_1MA.includes(id))
    .sort();
}

const showMoreRows = () =>
  document.querySelectorAll("[data-sidebar-show-more-threads]");

afterEach(() => {
  cleanup();
  resetPreferencesSyncForTest();
});

describe("tasks per project", () => {
  it("shows five rows, the open one and a running one among them, then Show N more", async () => {
    render();
    const more = await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toEqual(
      ["thr_0", "thr_1", "thr_2", RUNNING, OPEN].sort(),
    );
    expect(more.getAttribute("aria-expanded")).toBe("false");
    // An unread reply alone folds away and marks the row.
    expect(shownIn1ma()).not.toContain(UNREAD);
    expect(
      more.querySelector('[data-thread-status-glyph="unread-success"]'),
    ).not.toBeNull();
    // Website has two threads and no row.
    expect(showMoreRows()).toHaveLength(1);
  });

  it("draws Show N more like the project header: its colour, 12px text and a 12px chevron", async () => {
    render();
    const more = await screen.findByRole("button", { name: "Show 7 more" });
    const sizeStep = (node: Element | null): string | undefined => {
      for (let at = node; at; at = at.parentElement) {
        const step = [...at.classList].find((name) => /^text-(xs|sm|base|lg)$/.test(name));
        if (step) return step;
      }
      return undefined;
    };
    expect(more.classList).toContain("text-muted-foreground");
    expect(sizeStep(more)).toBe("text-xs");
    expect(sizeStep(screen.getAllByText("1ma", { exact: true })[0]!)).toBe(sizeStep(more));
    const chevron = more.querySelector('[data-icon="ChevronRight"]');
    expect(chevron?.getAttribute("class")).toMatch(/(^|\s)size-3(\s|$)/);
  });

  it("changes Show N more on hover as fast as the task rows", async () => {
    render();
    const more = await screen.findByRole("button", { name: "Show 7 more" });
    expect(more.classList).toContain("transition-none");
    expect(more.classList).not.toContain("transition-colors");
  });

  it("opens the rest and folds it back", async () => {
    render();
    fireEvent.click(await screen.findByRole("button", { name: "Show 7 more" }));
    const less = await screen.findByRole("button", { name: "Show less" });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    expect(
      less.querySelector('[data-thread-status-glyph="unread-success"]'),
    ).toBeNull();
    expect(shownIn1ma()).toEqual([...ALL_1MA].sort());
    fireEvent.click(less);
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toHaveLength(5);
  });

  it("folds the list back when its project folds", async () => {
    render();
    fireEvent.click(await screen.findByRole("button", { name: "Show 7 more" }));
    await screen.findByRole("button", { name: "Show less" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse 1ma section" }));
    expect(shownIn1ma()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Expand 1ma section" }));
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toHaveLength(5);
  });

  it("shows every thread at 0", async () => {
    render({ preferences: { threadsPerProject: 0 } });
    await screen.findByText("Thread 11");
    expect(shownIn1ma()).toEqual([...ALL_1MA].sort());
    expect(showMoreRows()).toHaveLength(0);
    expect(within(document.body).queryByText(/^Show \d+ more$/)).toBeNull();
  });

  it("keeps a running thread past the limit in creation order", async () => {
    render({ preferences: { chronologicalSort: "created" } });
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toEqual(
      ["thr_0", "thr_1", "thr_2", RUNNING, OPEN].sort(),
    );
  });

  it("keeps a task with an unsent draft past the limit", async () => {
    render({ drafts: ["thr_11"] });
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toEqual(
      ["thr_0", "thr_1", RUNNING, OPEN, "thr_11"].sort(),
    );
  });

  // The rows show a plugin's running status as work, so it may not fold away.
  it("keeps a task a plugin reports as running past the limit", async () => {
    render({
      rowStatuses: {
        thr_11: { icon: "AiContentGenerator01", label: "Plugin running", tone: "running" },
      },
    });
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toEqual(
      ["thr_0", "thr_1", RUNNING, OPEN, "thr_11"].sort(),
    );
  });

  it("marks only an unread reply on the row, not a hidden row's plugin badge", async () => {
    const rowStatuses: Record<string, PluginSidebarThreadRowStatus> = {
      thr_11: { icon: "Check", label: "Review complete", tone: "success" },
    };
    render({ rowStatuses });
    const more = await screen.findByRole("button", { name: "Show 7 more" });
    const glyph = more.querySelector("[data-thread-status-glyph]");
    expect(glyph?.getAttribute("data-thread-status-glyph")).toBe(
      "unread-success",
    );
    expect(glyph?.hasAttribute("data-row-status")).toBe(false);
    fireEvent.click(more);
    const less = await screen.findByRole("button", { name: "Show less" });
    expect(
      less.querySelector("[data-thread-status-glyph]")?.getAttribute(
        "data-thread-status-glyph",
      ) ?? "none",
    ).toBe("none");
    expect(less.querySelector("[data-row-status]")).toBeNull();
    cleanup();
    resetPreferencesSyncForTest();

    render({ rowStatuses, threads: changed(UNREAD, { lastReadAt: 1_000, isUnread: false }) });
    const read = await screen.findByRole("button", { name: "Show 7 more" });
    expect(read.querySelector("[data-row-status]")).toBeNull();
    expect(read.querySelector("[data-thread-status-glyph]")).toBeNull();
  });

  it("keeps a task with a draft even when its reply is unread", async () => {
    render({ drafts: [UNREAD] });
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toContain(UNREAD);
  });

  it("keeps an unread thread whose background command still runs", async () => {
    render({
      threads: changed(UNREAD, {
        activity: { backgroundCommands: 1 },
      } as Partial<Parameters<typeof makeSidebarThread>[0]>),
    });
    await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toContain(UNREAD);
  });

  it("applies to a project opened from More projects", async () => {
    render({
      preferences: { hiddenGroups: ["project:proj_1ma"] },
      activeThreadId: "thr_web_0",
    });
    const more = await screen.findByRole("button", { name: "More projects" });
    fireEvent.keyDown(more, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: /1ma/ }), {
      key: "ArrowRight",
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show 7 more" }));
    await screen.findByRole("button", { name: "Show less" });
    expect(shownIn1ma()).toEqual([...ALL_1MA].sort());
  });
});
