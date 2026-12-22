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
// Twelve threads in project 1ma, newest first: one runs, which puts it on top,
// one has an unread reply, and the open one sits past the first five.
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
const IN_ORDER = [RUNNING, ...ALL_1MA.filter((id) => id !== RUNNING)];
const FIRST_FIVE = IN_ORDER.slice(0, 5);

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

// In the order they stand on the screen.
function shownIn1ma(): string[] {
  return Array.from(
    document.querySelectorAll("a[data-sidebar-thread-id]"),
    (link) => link.getAttribute("data-sidebar-thread-id")!,
  )
    .filter((id) => ALL_1MA.includes(id));
}

const showMoreRows = () =>
  document.querySelectorAll("[data-sidebar-show-more-threads]");

afterEach(() => {
  cleanup();
  resetPreferencesSyncForTest();
});

describe("tasks per project", () => {
  it("shows the first five rows, the open one after them, then Show N more", async () => {
    render();
    const more = await screen.findByRole("button", { name: "Show 6 more" });
    expect(shownIn1ma()).toEqual([...FIRST_FIVE, OPEN]);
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
    const more = await screen.findByRole("button", { name: "Show 6 more" });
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
    const more = await screen.findByRole("button", { name: "Show 6 more" });
    expect(more.classList).toContain("transition-none");
    expect(more.classList).not.toContain("transition-colors");
  });

  it("opens the rest and folds it back", async () => {
    render();
    fireEvent.click(await screen.findByRole("button", { name: "Show 6 more" }));
    const less = await screen.findByRole("button", { name: "Show less" });
    expect(less.getAttribute("aria-expanded")).toBe("true");
    expect(
      less.querySelector('[data-thread-status-glyph="unread-success"]'),
    ).toBeNull();
    expect(shownIn1ma()).toEqual(IN_ORDER);
    fireEvent.click(less);
    await screen.findByRole("button", { name: "Show 6 more" });
    expect(shownIn1ma()).toEqual([...FIRST_FIVE, OPEN]);
  });

  it("folds the list back when its project folds", async () => {
    render();
    fireEvent.click(await screen.findByRole("button", { name: "Show 6 more" }));
    await screen.findByRole("button", { name: "Show less" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse 1ma section" }));
    expect(shownIn1ma()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Expand 1ma section" }));
    await screen.findByRole("button", { name: "Show 6 more" });
    expect(shownIn1ma()).toEqual([...FIRST_FIVE, OPEN]);
  });

  it("shows every thread at 0", async () => {
    render({ preferences: { threadsPerProject: 0 } });
    await screen.findByText("Thread 11");
    expect(shownIn1ma()).toEqual(IN_ORDER);
    expect(showMoreRows()).toHaveLength(0);
    expect(within(document.body).queryByText(/^Show \d+ more$/)).toBeNull();
  });

  // A task below the first five stays there whatever its state, so opening the
  // list only adds rows under the ones already shown.
  const LAST = "thr_11";
  const child = (extra: Partial<Parameters<typeof makeSidebarThread>[0]>) => [
    ...THREADS,
    makeSidebarThread({
      id: "thr_child",
      projectId: "proj_1ma",
      parentThreadId: LAST,
      title: "Child",
      createdAt: 1,
      updatedAt: 1,
      latestAttentionAt: 1,
      lastReadAt: 1,
      ...extra,
    } as Parameters<typeof makeSidebarThread>[0]),
  ];
  const LOWER_ROWS: [string, string, Parameters<typeof render>[0]][] = [
    ["has a draft", "draft", { drafts: [LAST] }],
    ["waits for an answer", "waiting-for-input", { threads: changed(LAST, { hasPendingInteraction: true }) }],
    [
      "failed",
      "unread-error",
      { threads: changed(LAST, { status: "error", lastReadAt: 0, isUnread: true }) },
    ],
    [
      "has a message that was not sent",
      "queued-failed",
      { threads: changed(LAST, { queuedWork: "failed" }) },
    ],
    [
      "has a message waiting to be sent",
      "queued-waiting",
      { threads: changed(LAST, { queuedWork: "waiting" }) },
    ],
    [
      "runs a command in the background",
      "background-command",
      {
        threads: changed(LAST, {
          activity: { backgroundCommands: 1 },
        } as Partial<Parameters<typeof makeSidebarThread>[0]>),
      },
    ],
    [
      "has a working child",
      "runtime",
      { threads: child({ status: "active", runtimeStatus: "active" }) },
    ],
  ];
  it.each(LOWER_ROWS)(
    "opens below the first five when a lower task %s, which marks the row",
    async (_, indicator, options) => {
      const threads = (options!.threads ?? THREADS).map((thread) =>
        thread.id === UNREAD ? { ...thread, isUnread: false } : thread,
      );
      render({ ...options, threads, activeThreadId: "thr_0" });
      const more = await screen.findByRole("button", { name: "Show 7 more" });
      expect(shownIn1ma()).toEqual(FIRST_FIVE);
      expect(
        more
          .querySelector("[data-thread-status-glyph]")
          ?.getAttribute("data-thread-status-glyph"),
      ).toBe(indicator);
      fireEvent.click(more);
      const less = await screen.findByRole("button", { name: "Show less" });
      expect(shownIn1ma().slice(0, 5)).toEqual(FIRST_FIVE);
      expect(shownIn1ma()).toHaveLength(ALL_1MA.length);
      expect(less.querySelector("[data-thread-status-glyph]")).toBeNull();
    },
  );

  // The states of several hidden tasks: the row shows the one that a folded
  // bot would show, not a mix of them.
  const lower = (
    states: Record<string, Partial<Parameters<typeof makeSidebarThread>[0]>>,
  ) =>
    THREADS.map((thread) =>
      makeSidebarThread({
        ...thread,
        isUnread: false,
        lastReadAt: thread.latestAttentionAt,
        ...states[thread.id],
      } as Parameters<typeof makeSidebarThread>[0]),
    );
  const unread = { isUnread: true, lastReadAt: 0 };
  const inBackground = { activity: { backgroundCommands: 1 } } as Partial<
    Parameters<typeof makeSidebarThread>[0]
  >;
  it.each<[string, Parameters<typeof render>[0], string]>([
    [
      "work over an unread reply",
      { threads: lower({ thr_10: unread, thr_11: inBackground }) },
      "background-command",
    ],
    [
      "a question over a failure",
      {
        threads: lower({
          thr_10: { ...unread, status: "error" },
          thr_11: { hasPendingInteraction: true },
        }),
      },
      "waiting-for-input",
    ],
    [
      "one task's work without another one's draft",
      { threads: lower({ thr_10: inBackground }), drafts: ["thr_11"] },
      "background-command",
    ],
    [
      "nothing for an archived task",
      {
        threads: lower({ thr_11: { ...unread, archivedAt: 5, isArchived: true } }),
        preferences: { threadLifecycles: ["active", "archived"] },
      },
      "none",
    ],
  ])("shows %s", async (_, options, indicator) => {
    render({ ...options, activeThreadId: "thr_0" });
    const more = await screen.findByRole("button", { name: "Show 7 more" });
    expect(
      more
        .querySelector("[data-thread-status-glyph]")
        ?.getAttribute("data-thread-status-glyph") ?? "none",
    ).toBe(indicator);
  });

  it("keeps a running task in its place in creation order and marks the row", async () => {
    render({ preferences: { chronologicalSort: "created" }, activeThreadId: "thr_0" });
    const more = await screen.findByRole("button", { name: "Show 7 more" });
    expect(shownIn1ma()).toEqual(ALL_1MA.slice(0, 5));
    expect(more.querySelector('[data-thread-status-glyph="runtime"]')).not.toBeNull();
  });

  // The rows show a plugin's running status as work, so the row does too.
  it("marks the row for a lower task a plugin reports as running", async () => {
    render({
      rowStatuses: {
        thr_10: { icon: "Check", label: "Review complete", tone: "success" },
        thr_11: { icon: "AiContentGenerator01", label: "Plugin running", tone: "running" },
      },
    });
    const more = await screen.findByRole("button", { name: "Show 6 more" });
    expect(shownIn1ma()).toEqual([...FIRST_FIVE, OPEN]);
    expect(more.querySelector("[data-row-status]")?.getAttribute("data-row-status")).toBe(
      "Plugin running",
    );
    fireEvent.click(more);
    const less = await screen.findByRole("button", { name: "Show less" });
    expect(less.querySelector("[data-row-status]")).toBeNull();
  });

  it("marks only an unread reply on the row, not a hidden row's plugin badge", async () => {
    const rowStatuses: Record<string, PluginSidebarThreadRowStatus> = {
      thr_11: { icon: "Check", label: "Review complete", tone: "success" },
    };
    render({ rowStatuses });
    const more = await screen.findByRole("button", { name: "Show 6 more" });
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
    const read = await screen.findByRole("button", { name: "Show 6 more" });
    expect(read.querySelector("[data-row-status]")).toBeNull();
    expect(read.querySelector("[data-thread-status-glyph]")).toBeNull();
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
    expect(shownIn1ma()).toEqual(IN_ORDER);
  });
});
