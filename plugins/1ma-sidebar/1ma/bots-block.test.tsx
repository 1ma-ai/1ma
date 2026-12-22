// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { createStore, Provider } from "jotai";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
// jsdom draws nothing, so it has no scrollIntoView; the block calls it after a drop.
Element.prototype.scrollIntoView = vi.fn();
vi.mock("sonner", () => ({ toast: toasts }));
// The list's drags end in this one; the provider makes it with the list.
const captured = vi.hoisted(() => ({ drop: undefined as unknown }));
vi.mock("./thread-drop.js", async (importOriginal) => {
  const module = await importOriginal<typeof ThreadDrop>();
  return { ...module, createBotDrop: () => (captured.drop = module.createBotDrop()) };
});
// The host looks for drafts only among the threads it is given; the test
// kit's stand-in returns every draft.
vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => {
  const sdk = await importOriginal<typeof PluginSdkApp>();
  const { useMemo } = await import("react");
  return {
    ...sdk,
    useSidebarThreadDraftIds: (threads?: readonly { id: string; projectId: string }[]) => {
      const drafts = sdk.useSidebarThreadDraftIds(threads);
      return useMemo(
        () =>
          threads === undefined
            ? drafts
            : new Set(threads.map(({ id }) => id).filter((id) => drafts.has(id))),
        [drafts, threads],
      );
    },
  };
});
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import type {
  ExperimentalSidebarNavigationItem,
  PluginSidebarThreadRowStatus,
} from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import {
  SIDEBAR_HOVER_ACTIONS_CLASS,
  SIDEBAR_HOVER_ACTIONS_FADE_CLASS,
} from "@/components/ui/sidebar-hover-actions";
import { makePluginProject, makeSidebarThread } from "../app/model/fixtures.js";
import { resetPreferencesSyncForTest } from "../app/preferences/preferences-sync.js";
import { defaultPreferences } from "../shared/preferences.js";
import { bodyPath } from "./bots/avatar.js";
import type { BotMember, BotSection, BotSummary, BotThread } from "./bots/contract.js";
import { strings } from "./strings.js";
import type * as ThreadDrop from "./thread-drop.js";
import type { BotDrop, BotDropTarget } from "./thread-drop.js";

const app = await loadPluginApp(() => import("../app"));
const { useBotConversations, useMainThread } = await import("./BotsBlock.js");
const threadList = app.threadLists[0]!;
// What an opened conversation unfolds lives in the window's store, so every
// test gets a window of its own.
let store = createStore();
const registration: typeof threadList = {
  ...threadList,
  component: (props) => (
    <Provider store={store}>
      <threadList.component {...props} />
    </Provider>
  ),
};
const scrollElement = document.createElement("div");

const PROJECTS = [makePluginProject({ id: "proj_app", name: "App" })];
const THREADS = [
  makeSidebarThread({ id: "thr_bot", projectId: "proj_app", title: "Creatives", createdAt: 3 }),
  makeSidebarThread({
    id: "thr_bot_child",
    projectId: "proj_app",
    title: "Banner draft",
    parentThreadId: "thr_bot",
    createdAt: 2,
  }),
  makeSidebarThread({ id: "thr_plain", projectId: "proj_app", title: "Plain chat", createdAt: 1 }),
];
const BOTS_PANEL = {
  id: "plugin:1ma-bots:bots",
  label: "Bots",
  icon: { kind: "plugin" },
  action: { kind: "open-plugin-panel", pluginId: "1ma-bots", panelId: "bots" },
  isDisabled: false,
  isVisible: true,
  isLoading: false,
  pluginId: "1ma-bots",
  shortcut: null,
} as unknown as ExperimentalSidebarNavigationItem;

// A bot with its conversations in order.
interface Bot extends BotSummary {
  threads: Omit<BotThread, "position">[];
}

const chat = (
  threadId: string,
  completed = false,
  startedFromBot = true,
): Bot["threads"][number] => ({
  threadId,
  startedFromBot,
  completed,
  assignment: `joined_${threadId}`,
});

function marketer(hidden = false): Bot {
  return {
    id: "bot_m",
    name: "Marketer",
    role: "Landing pages",
    appearance: { shape: "circle", face: "calm", color: "#7c6cf0" },
    capabilities: [],
    hidden,
    threads: [chat("thr_bot")],
  };
}

const eachKey = <Value,>(input: unknown, read: (key: string) => Value): Record<string, Value> =>
  Object.fromEntries((input as { keys: string[] }).keys.map((key) => [key, read(key)]));

interface Bots {
  bots: Bot[];
  // Left out, 1ma-bots is a version without sections.
  sections?: BotSection[];
}

// 1ma-bots' reads of these bots.
function readsOf(bots: () => Bots | Promise<Bots>) {
  return {
    "bots.v2.list": async () => {
      const read = await bots();
      return {
        bots: read.bots.map(({ threads: _threads, ...summary }) => summary),
        ...(read.sections && { sections: read.sections }),
      };
    },
    "bots.v2.forThreads": async (input: unknown) => {
      const members = new Map<string, BotMember>();
      for (const bot of (await bots()).bots) {
        for (const [position, { threadId, ...member }] of bot.threads.entries()) {
          members.set(threadId, { botId: bot.id, ...member, position });
        }
      }
      return eachKey(input, (threadId) => members.get(threadId) ?? null);
    },
    "bots.v2.threads": async (input: unknown) => {
      const { botId, from } = input as { botId: string; from: BotDropTarget["place"] };
      const bot = (await bots()).bots.find(({ id }) => id === botId)!;
      const threads = bot.threads.map((thread, position) => ({ ...thread, position }));
      return { threads: threads.slice(...(from === "first" ? [0, 1] : [-1])), next: null };
    },
  };
}

function drag(threadIds: string[], target: BotDropTarget | null) {
  const drop = captured.drop as BotDrop;
  drop.start(threadIds);
  drop.over(target);
  return drop;
}

const on = (place: BotDropTarget["place"]): BotDropTarget => ({ botId: "bot_m", place });

function render(options: {
  bots?: () => Bots | Promise<Bots>;
  writes?: Record<string, (input: unknown) => unknown>;
  reads?: Partial<ReturnType<typeof readsOf>>;
  botsInstalled?: boolean;
  settings?: Record<string, boolean>;
  setPreference?: (input: unknown) => unknown;
  setHidden?: (input: unknown) => unknown;
  assign?: (input: unknown) => unknown;
  main?: () => { threadId: string | null };
  threads?: typeof THREADS;
  projects?: typeof PROJECTS;
  compact?: boolean;
  preferences?: Partial<ReturnType<typeof defaultPreferences>>;
  activeThreadId?: string;
  drafts?: string[];
  rowStatuses?: Record<string, PluginSidebarThreadRowStatus>;
}) {
  return renderSlot(
    registration,
    {
      activeThreadId: options.activeThreadId ?? null,
      activeProjectId: null,
      isCompactViewport: options.compact ?? false,
      onNavigate: vi.fn(),
      experimental_scrollElement: scrollElement,
    },
    {
      sidebarThreads: {
        projects: options.projects ?? PROJECTS,
        sections: [],
        threads: options.threads ?? THREADS,
      },
      sidebarNavigation: { items: options.botsInstalled === false ? [] : [BOTS_PANEL] },
      sidebarDraftThreadIds: options.drafts,
      sidebarRowStatuses: options.rowStatuses,
      settings: options.settings,
      rpc: {
        listPreferences: () => ({
          preferences: { ...defaultPreferences(), ...options.preferences },
        }),
        setPreference: options.setPreference ?? ((input: unknown) => input),
        ...readsOf(options.bots ?? (() => ({ bots: [] }))),
        ...options.reads,
        "bots.v2.main": options.main ?? (() => ({ threadId: null })),
        "bots.v2.mains": (input: unknown) =>
          eachKey(input, () => options.main?.().threadId ?? null),
        "bots.v1.setHidden": options.setHidden ?? (() => ({ ok: true })),
        "bots.v2.assign": options.assign ?? (() => ({ botId: "bot_m", startedFromBot: false })),
        ...options.writes,
      },
    },
  );
}

function threadIdsInList(): string[] {
  return Array.from(document.querySelectorAll("[data-sidebar-thread-id]"), (element) =>
    element.getAttribute("data-sidebar-thread-id"),
  ).filter((id): id is string => id !== null);
}

function botElement(botId: string): HTMLElement {
  const element = document.querySelector<HTMLElement>(`[data-bot-id="${botId}"]`);
  if (element === null) throw new Error(`no bot ${botId}`);
  return element;
}

function threadIdsIn(element: HTMLElement): string[] {
  return Array.from(element.querySelectorAll("a[data-sidebar-thread-id]"), (link) =>
    link.getAttribute("data-sidebar-thread-id"),
  ).filter((id): id is string => id !== null);
}

function rowOf(threadId: string): HTMLElement | null {
  return (
    botElement("bot_m")
      .querySelector(`[data-sidebar-thread-id="${threadId}"]`)
      ?.closest<HTMLElement>(".bb-sidebar-hover-actions-row") ?? null
  );
}

function branchOf(row: Element | null | undefined): string | null {
  return (
    row
      ?.querySelector(":scope > [data-sidebar-tree-branch]")
      ?.getAttribute("data-sidebar-tree-branch") ?? null
  );
}

afterEach(() => {
  cleanup();
  resetPreferencesSyncForTest();
  store = createStore();
});

describe("the bots block", () => {
  it("shows a bot above the projects and its conversations only under it", async () => {
    render({ bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Marketer");
    await screen.findByText("Plain chat");
    const bot = botElement("bot_m");
    expect(threadIdsIn(bot)).toEqual(["thr_bot", "thr_bot_child"]);
    expect(threadIdsInList().filter((id) => id === "thr_bot")).toHaveLength(1);
    expect(threadIdsInList().filter((id) => id === "thr_bot_child")).toHaveLength(1);
    const bots = screen.getByText("Marketer");
    const plain = screen.getByText("Plain chat");
    expect(bots.compareDocumentPosition(plain) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("is not drawn until the first bot exists, and appears with it", async () => {
    let bots: Bot[] = [];
    const view = render({ bots: () => ({ bots }) });
    await screen.findByText("Creatives");
    expect(document.querySelector("[data-1ma-bots-block]")).toBeNull();
    expect(screen.queryByText(strings.title)).toBeNull();
    expect(screen.queryByRole("button", { name: strings.newBot })).toBeNull();
    bots = [marketer()];
    await view.behavior.experimental_invalidateRpc(null, "1ma-bots");
    await screen.findByText("Marketer");
    expect(document.querySelector("[data-1ma-bots-block]")).not.toBeNull();
    bots = [];
    await view.behavior.experimental_invalidateRpc(null, "1ma-bots");
    await waitFor(() => expect(document.querySelector("[data-1ma-bots-block]")).toBeNull());
    expect(threadIdsInList()).toContain("thr_bot");
  });

  it("collapsed, it still says when the bots cannot be read", async () => {
    let bots: Bot[] = [marketer()];
    let fail = false;
    const view = render({
      preferences: { collapsedBots: ["bots"] },
      bots: () => {
        if (fail) throw new Error("1ma-bots is reloading");
        return { bots };
      },
    });
    await waitFor(() => expect(document.querySelector("[data-1ma-bots-block]")).not.toBeNull());
    expect(screen.queryByText("Marketer")).toBeNull();
    bots = [];
    await view.behavior.experimental_invalidateRpc(null, "1ma-bots");
    await waitFor(() => expect(document.querySelector("[data-1ma-bots-block]")).toBeNull());
    fail = true;
    await view.behavior.experimental_invalidateRpc(null, "1ma-bots");
    await screen.findByText(strings.unavailable);
    expect(threadIdsInList()).toContain("thr_bot");
    fail = false;
    bots = [marketer()];
    await view.behavior.experimental_invalidateRpc(null, "1ma-bots");
    await waitFor(() => expect(screen.queryByText(strings.unavailable)).toBeNull());
    expect(screen.queryByText("Marketer")).toBeNull();
  });

  it("says the bots are unavailable while 1ma-bots is older than bots.v2, and shows them once it is updated", async () => {
    let updated = false;
    const view = render({
      bots: () => {
        if (!updated)
          throw Object.assign(new Error('plugin "1ma-bots" has no rpc method "bots.v2.list"'), {
            code: "unknown_method",
          });
        return { bots: [marketer()] };
      },
    });
    await screen.findByText(strings.unavailable);
    expect(threadIdsInList()).toEqual(expect.arrayContaining(["thr_bot", "thr_plain"]));
    updated = true;
    await view.behavior.experimental_invalidateRpc(null, "1ma-bots");
    await screen.findByText("Marketer");
    expect(screen.queryByText(strings.unavailable)).toBeNull();
    expect(threadIdsIn(botElement("bot_m"))).toEqual(["thr_bot", "thr_bot_child"]);
  });

  it("draws nothing while it is not yet known whether there is a bot", async () => {
    render({ bots: () => new Promise<never>(() => undefined) });
    await screen.findByText("Creatives");
    expect(document.querySelector("[data-1ma-bots-block]")).toBeNull();
  });

  it("draws the bot before membership arrives and keeps project tasks visible", async () => {
    const bots = () => ({ bots: [marketer()] });
    let answer = () => {};
    const membership = new Promise<void>((resolve) => (answer = resolve));
    render({
      bots,
      reads: {
        "bots.v2.forThreads": async (input) => {
          await membership;
          return readsOf(bots)["bots.v2.forThreads"](input);
        },
      },
    });
    const row = await screen.findByText("Marketer");
    const face = () => botElement("bot_m").querySelector("[data-1ma-coworker-face]");
    expect(face()?.getAttribute("data-1ma-coworker-face")).toBe("neutral");
    expect(face()?.classList.contains("size-8")).toBe(true);
    expect(botElement("bot_m").querySelector("[data-1ma-bot-avatar]")).not.toBeNull();
    expect(
      (captured.drop as BotDrop)
        .places()
        .map(({ target }) => target.place)
        .sort(),
    ).toEqual(["first", "last"]);
    const group = within(botElement("bot_m"));
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    expect(group.queryByText(/no (tasks|threads|conversations)/iu)).toBeNull();
    expect(group.queryByRole("button", { name: /show .*more/iu })).toBeNull();
    expect(threadIdsInList().sort()).toEqual(THREADS.map(({ id }) => id).sort());
    answer();
    await within(botElement("bot_m")).findByText("Creatives");
    expect(screen.getByText("Marketer")).toBe(row);
    expect(face()?.classList.contains("size-8")).toBe(true);
    expect(threadIdsInList().filter((id) => id === "thr_bot")).toHaveLength(1);
  });

  it("reads main conversations together and keeps their badges quiet until the answer", async () => {
    let answer = () => {};
    const mains = new Promise<void>((resolve) => (answer = resolve));
    const read = vi.fn(async (input: unknown) => {
      await mains;
      return eachKey(input, (key) => (key === "bot_m" ? "thr_bot" : "thr_plain"));
    });
    render({
      bots: () => ({
        bots: [
          marketer(),
          { ...marketer(), id: "bot_a", name: "Analyst", threads: [chat("thr_plain")] },
        ],
      }),
      threads: THREADS.map((row) => ({
        ...row,
        status: "active" as const,
        runtimeStatus: "active" as const,
      })),
      writes: { "bots.v2.mains": read },
      preferences: { collapsedBots: ["bot_m"] },
    });
    await screen.findByText("Analyst");
    await within(botElement("bot_a")).findByText("Plain chat");
    await waitFor(() =>
      expect(read.mock.calls).toEqual([[{ keys: expect.arrayContaining(["bot_m", "bot_a"]) }]]),
    );
    const face = botElement("bot_m").querySelector("[data-1ma-coworker-face]");
    expect(face?.getAttribute("data-1ma-coworker-face")).toBe("neutral");
    expect(face?.getAttribute("data-1ma-coworker-motion")).not.toBe("working");
    expect(document.querySelector("[data-1ma-bot-status-badge]")).toBeNull();
    answer();
    await waitFor(() =>
      expect(
        botElement("bot_m")
          .querySelector("[data-1ma-bot-status-badge] [data-thread-status-glyph]")
          ?.getAttribute("data-thread-status-glyph"),
      ).toBe("runtime"),
    );
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("when the bots' conversations cannot be read, it says so and the projects show them", async () => {
    render({
      bots: () => ({ bots: [marketer()] }),
      reads: {
        "bots.v2.forThreads": () => {
          throw new Error("1ma-bots is reloading");
        },
      },
    });
    await screen.findByText(strings.unavailable);
    await screen.findByText("Creatives");
  });

  it("draws a bot from an older 1ma-bots by the nearest look", async () => {
    const appearance = { shape: "pill", face: "happy", color: "#e07a2c" } as const;
    render({ bots: () => ({ bots: [{ ...marketer(), appearance, threads: [] }] }) });
    await screen.findByText("Marketer");
    const face = botElement("bot_m").querySelector("[data-1ma-coworker-face]")!;
    expect(face.getAttribute("data-1ma-coworker-face")).toBe("happy");
    expect(face.querySelector("path")?.getAttribute("d")).toBe(bodyPath("capsule"));
    expect(face.querySelector("path")?.getAttribute("fill")).toBe("#e07a2c");
  });

  describe("a bot's face", () => {
    const look = {
      shape: "hexagon",
      expression: "proud",
      color: "#3b93f0",
      motion: "lively",
    } as const;
    const withThread = (thread: Partial<Parameters<typeof makeSidebarThread>[0]>) =>
      render({
        threads: [
          makeSidebarThread({
            id: "thr_bot",
            projectId: "proj_app",
            title: "Creatives",
            ...thread,
          }),
        ],
        bots: () => ({ bots: [{ ...marketer(), look }] }),
      });
    const face = async () => {
      await screen.findByText("Marketer");
      return botElement("bot_m").querySelector("[data-1ma-coworker-face]")!;
    };

    it("is asleep long after its last task moved", async () => {
      withThread({ updatedAt: 1, latestAttentionAt: 1 });
      const drawn = await face();
      expect(drawn.getAttribute("data-1ma-coworker-face")).toBe("sleepy");
      expect(drawn.getAttribute("data-1ma-coworker-motion")).toBe("lively");
      expect(drawn.querySelector("path")?.getAttribute("d")).toBe(bodyPath("hexagon"));
    });

    it("is the chosen one, moving, while a thread works", async () => {
      withThread({ status: "active", runtimeStatus: "active" });
      const drawn = await face();
      await waitFor(() => expect(drawn.getAttribute("data-1ma-coworker-motion")).toBe("working"));
      expect(drawn.getAttribute("data-1ma-coworker-face")).toBe("proud");
    });

    it("is the chosen one, awake, while a thread waits for an answer", async () => {
      withThread({ hasPendingInteraction: true });
      const drawn = await face();
      await waitFor(() => expect(drawn.getAttribute("data-1ma-coworker-face")).toBe("proud"));
      expect(drawn.getAttribute("data-1ma-coworker-motion")).toBe("lively");
    });

    it("is the chosen one, awake, while a thread has an unread error", async () => {
      withThread({ status: "error" });
      const drawn = await face();
      await waitFor(() => expect(drawn.getAttribute("data-1ma-coworker-face")).toBe("proud"));
    });

    const withTwo = (
      second: NonNullable<Parameters<typeof makeSidebarThread>[0]> & { id: string },
      completed: boolean,
    ) =>
      render({
        threads: [
          makeSidebarThread({ id: "thr_bot", projectId: "proj_app", title: "Creatives" }),
          makeSidebarThread({ projectId: "proj_app", ...second }),
        ],
        bots: () => ({
          bots: [{ ...marketer(), look, threads: [chat("thr_bot"), chat(second.id, completed)] }],
        }),
      });

    it("is working while a thread marked done still runs a command", async () => {
      withTwo(
        {
          id: "thr_done",
          title: "Report",
          activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 1, planMode: 0 },
        },
        true,
      );
      const drawn = await face();
      await waitFor(() => expect(drawn.getAttribute("data-1ma-coworker-motion")).toBe("working"));
      expect(drawn.getAttribute("data-1ma-coworker-face")).toBe("proud");
    });

    it("is awake while a subthread has an unread error", async () => {
      withTwo(
        {
          id: "thr_sub",
          title: "Banner draft",
          parentThreadId: "thr_bot",
          status: "error",
          isUnread: true,
        },
        false,
      );
      const drawn = await face();
      await waitFor(() => expect(drawn.getAttribute("data-1ma-coworker-face")).toBe("proud"));
    });
  });

  it("with only hidden bots it stays, so they can be shown again", async () => {
    render({ bots: () => ({ bots: [marketer(true)] }) });
    await screen.findByText(strings.hiddenBots(1));
  });

  it("without 1ma Bots the list is bb's own", async () => {
    render({ botsInstalled: false, bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Creatives");
    expect(screen.queryByText(strings.title)).toBeNull();
    expect(screen.queryByText("Marketer")).toBeNull();
  });

  it("turned off in settings, the list is bb's own", async () => {
    render({ settings: { showBots: false }, bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Creatives");
    expect(screen.queryByText("Marketer")).toBeNull();
  });

  it("a hidden bot's conversations stay in their project", async () => {
    render({ bots: () => ({ bots: [marketer(true)] }) });
    await screen.findByText("Creatives");
    expect(screen.queryByText("Marketer")).toBeNull();
  });

  it("when bots cannot be read, it says so and the projects show every conversation", async () => {
    render({
      bots: () => {
        throw new Error("1ma-bots is reloading");
      },
    });
    await screen.findByText(strings.unavailable);
    await screen.findByText("Creatives");
    await screen.findByText("Banner draft");
  });
});

describe("Codex review of stage 2: a bot with only done conversations", () => {
  it("still opens its list, and Done reaches the conversation", async () => {
    render({
      bots: () => ({
        bots: [
          {
            ...marketer(),
            threads: [chat("thr_bot", true)],
          },
        ],
      }),
    });
    await screen.findByText("Marketer");
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    fireEvent.click(await screen.findByText(strings.done(1)));
    expect(threadIdsIn(botElement("bot_m"))).toEqual(["thr_bot", "thr_bot_child"]);
  });
});

describe("a done conversation that is working again", () => {
  it("shows with the open conversations while it runs", async () => {
    render({
      threads: THREADS.map((thread) =>
        thread.id === "thr_bot" ? { ...thread, status: "active" as const } : thread,
      ),
      main: () => ({ threadId: "thr_bot" }),
      bots: () => ({
        bots: [
          {
            ...marketer(),
            threads: [chat("thr_bot", true)],
          },
        ],
      }),
    });
    await screen.findByText("Marketer");
    expect(threadIdsIn(botElement("bot_m"))).toEqual(["thr_bot", "thr_bot_child"]);
    expect(screen.queryByText(strings.done(1))).toBeNull();
  });
});

describe("a click on a bot", () => {
  const open = () =>
    fireEvent.click(screen.getByRole("button", { name: strings.openBot("Marketer") }));

  it("opens the conversation 1ma Bots names at that moment", async () => {
    let main = "thr_bot";
    const view = render({
      bots: () => ({ bots: [marketer()] }),
      main: () => ({ threadId: main }),
    });
    await screen.findByText("Marketer");
    main = "thr_plain";
    open();
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toContainEqual(
        expect.objectContaining({ threadId: "thr_plain" }),
      ),
    );
    expect(view.inspection.navigateCalls).toHaveLength(1);
  });

  it("offers a new conversation when the bot has no open one", async () => {
    const view = render({ bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Marketer");
    open();
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toContainEqual({
        method: "openUrl",
        url: "/plugins/1ma-bots/bots/bot_m/chat",
      }),
    );
  });

  // Owner, 02.12: opening the bot's thread by its row must not unfold
  // the list, as opening a parent thread does not unfold its sub-threads.
  it("leaves a folded bot folded when it opens its thread, but shows another one opened elsewhere", async () => {
    const props = (activeThreadId: string | null) => ({
      activeThreadId,
      activeProjectId: null,
      isCompactViewport: false,
      onNavigate: vi.fn(),
      experimental_scrollElement: scrollElement,
    });
    const view = render({
      bots: () => ({ bots: [{ ...marketer(), threads: [chat("thr_bot"), chat("thr_other")] }] }),
      threads: [
        ...THREADS,
        makeSidebarThread({ id: "thr_other", projectId: "proj_app", title: "Other" }),
      ],
      main: () => ({ threadId: "thr_bot" }),
      preferences: { collapsedBots: ["bot_m"] },
    });
    await screen.findByText("Marketer");
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    open();
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toContainEqual(
        expect.objectContaining({ threadId: "thr_bot" }),
      ),
    );
    view.lifecycle.rerender(<registration.component {...props("thr_bot")} />);
    await screen.findByText("Marketer");
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    view.lifecycle.rerender(<registration.component {...props("thr_other")} />);
    await waitFor(() => expect(threadIdsIn(botElement("bot_m"))).toContain("thr_other"));
  });

  it("shows the bot's thread again when it is reopened later from elsewhere", async () => {
    const props = (activeThreadId: string | null) => ({
      activeThreadId,
      activeProjectId: null,
      isCompactViewport: false,
      onNavigate: vi.fn(),
      experimental_scrollElement: scrollElement,
    });
    const view = render({
      bots: () => ({ bots: [{ ...marketer(), threads: [chat("thr_bot")] }] }),
      threads: [
        ...THREADS,
        makeSidebarThread({ id: "thr_plain", projectId: "proj_app", title: "Plain" }),
      ],
      main: () => ({ threadId: "thr_bot" }),
      preferences: { collapsedBots: ["bot_m"] },
    });
    await screen.findByText("Marketer");
    open();
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toContainEqual(
        expect.objectContaining({ threadId: "thr_bot" }),
      ),
    );
    view.lifecycle.rerender(<registration.component {...props("thr_bot")} />);
    await screen.findByText("Marketer");
    view.lifecycle.rerender(<registration.component {...props("thr_plain")} />);
    await screen.findByText("Marketer");
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    view.lifecycle.rerender(<registration.component {...props("thr_bot")} />);
    await waitFor(() => expect(threadIdsIn(botElement("bot_m"))).toContain("thr_bot"));
  });

  // Opening a task shows where it is in this window only, as bb's groups do.
  const FOLDED = [
    { name: "a folded bot", folded: ["bot_m"] },
    { name: "a folded section", folded: ["section:sec_dev"] },
    { name: "the folded block", folded: ["bots"] },
    { name: "all three", folded: ["bots", "section:sec_dev", "bot_m"] },
  ];
  it.each([
    ...FOLDED.map((fold) => ({ ...fold, what: "a conversation", completed: false })),
    ...FOLDED.map((fold) => ({ ...fold, what: "a done conversation", completed: true })),
    { what: "a done conversation", name: "an open bot", folded: [], completed: true },
  ])(
    "shows $what opened elsewhere inside $name and saves no fold",
    async ({ folded, completed }) => {
      const props = (activeThreadId: string | null) => ({
        activeThreadId,
        activeProjectId: null,
        isCompactViewport: false,
        onNavigate: vi.fn(),
        experimental_scrollElement: scrollElement,
      });
      const writes: unknown[] = [];
      const view = render({
        bots: () => ({
          bots: [{ ...marketer(), sectionId: "sec_dev", threads: [chat("thr_bot", completed)] }],
          sections: [{ id: "sec_dev", name: "Dev" }],
        }),
        activeThreadId: "thr_plain",
        preferences: { collapsedBots: folded },
        setPreference: (input) => {
          writes.push(input);
          return input;
        },
      });
      await waitFor(() => expect(document.querySelector("[data-1ma-bots-block]")).not.toBeNull());
      await screen.findByText("Plain chat");
      expect(threadIdsInList()).not.toContain("thr_bot");
      view.lifecycle.rerender(<registration.component {...props("thr_bot")} />);
      await waitFor(() => expect(threadIdsIn(botElement("bot_m"))).toContain("thr_bot"));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(writes).toEqual([]);
    },
  );

  it("shows a done conversation opened elsewhere after its bot was folded with Done open", async () => {
    const props = (activeThreadId: string | null) => ({
      activeThreadId,
      activeProjectId: null,
      isCompactViewport: false,
      onNavigate: vi.fn(),
      experimental_scrollElement: scrollElement,
    });
    const view = render({
      bots: () => ({ bots: [{ ...marketer(), threads: [chat("thr_bot", true)] }] }),
      activeThreadId: "thr_plain",
    });
    fireEvent.click(await screen.findByText(strings.done(1)));
    fireEvent.click(screen.getByRole("button", { name: strings.collapse("Marketer") }));
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    view.lifecycle.rerender(<registration.component {...props("thr_bot")} />);
    await waitFor(() => expect(threadIdsIn(botElement("bot_m"))).toContain("thr_bot"));
    fireEvent.click(screen.getByText(strings.done(1)));
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
  });

  it.each([
    ["an open conversation", false],
    ["a done conversation", true],
  ])("on load it shows the bot of %s, still folded", async (_name, completed) => {
    render({
      bots: () => ({
        bots: [{ ...marketer(), sectionId: "sec_dev", threads: [chat("thr_bot", completed)] }],
        sections: [{ id: "sec_dev", name: "Dev" }],
      }),
      activeThreadId: "thr_bot",
      preferences: { collapsedBots: ["bots", "section:sec_dev", "bot_m"] },
    });
    await screen.findByText("Marketer");
    expect(botElement("bot_m").querySelector("[data-1ma-bot-current]")).not.toBeNull();
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
  });

  it("says why it could not open", async () => {
    const view = render({
      bots: () => ({ bots: [marketer()] }),
      main: () => {
        throw new Error("1ma-bots is reloading");
      },
    });
    await screen.findByText("Marketer");
    open();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("1ma-bots is reloading"));
    expect(view.inspection.navigateCalls).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the avatar's main conversation is read again when a conversation starts working", async () => {
    let main = "thr_bot";
    function Probe() {
      const [status, setStatus] = useState<"idle" | "active">("idle");
      const open = [THREADS[0]!, { ...THREADS[2]!, status }];
      const thread = useMainThread(marketer(), { open, done: [] });
      return <button onClick={() => setStatus("active")}>{thread?.id ?? "none"}</button>;
    }
    renderSlot({ component: Probe as never }, {} as never, {
      rpc: { "bots.v2.mains": (input: unknown) => eachKey(input, () => main) },
    });
    const button = await screen.findByText("thr_bot");
    main = "thr_plain";
    fireEvent.click(button);
    await screen.findByText("thr_plain");
  });

  it("the avatar's main conversation is read again when a conversation changes during the first reading", async () => {
    let answerFirst = () => {};
    let reads = 0;
    function Probe() {
      const [status, setStatus] = useState<"idle" | "active">("idle");
      const open = [THREADS[0]!, { ...THREADS[2]!, status }];
      const thread = useMainThread(marketer(), { open, done: [] });
      return (
        <button onClick={() => setStatus("active")}>
          {status}: {thread?.id ?? "none"}
        </button>
      );
    }
    renderSlot({ component: Probe as never }, {} as never, {
      rpc: {
        "bots.v2.mains": async () => {
          reads += 1;
          if (reads > 1) return { bot_m: "thr_plain" };
          await new Promise<void>((resolve) => (answerFirst = resolve));
          return { bot_m: "thr_bot" };
        },
      },
    });
    const button = screen.getByRole("button");
    await waitFor(() => expect(reads).toBe(1));
    fireEvent.click(button);
    await waitFor(() => expect(button.textContent).toBe("active: none"));
    answerFirst();
    await waitFor(() => expect(button.textContent).toBe("active: thr_plain"));
    expect(reads).toBe(2);
  });
});

describe("nested conversations of a bot", () => {
  const nested = (
    id: string,
    parentThreadId: string | null = null,
    extra: Parameters<typeof makeSidebarThread>[0] = {},
  ) => makeSidebarThread({ id, projectId: "proj_app", title: id, parentThreadId, ...extra });
  // thr_spawned has no place of its own in the bot; it is newer than its siblings.
  const TREE = [
    nested("thr_second", "thr_parent", { createdAt: 1 }),
    nested("thr_spawned", "thr_parent", { createdAt: 9 }),
    nested("thr_first", "thr_parent", { createdAt: 2 }),
    nested("thr_parent"),
    nested("thr_main"),
  ];
  const memberOrder = ["thr_second", "thr_main", "thr_parent", "thr_first"];
  const withDone = (done: string[], order = memberOrder): Bot => ({
    ...marketer(),
    threads: order.map((threadId) => chat(threadId, done.includes(threadId))),
  });
  const changed = (id: string, extra: Parameters<typeof makeSidebarThread>[0]) =>
    TREE.map((thread) => (thread.id === id ? { ...thread, ...extra } : thread) as typeof thread);
  async function rows(done: string[], threads = TREE) {
    const view = render({ bots: () => ({ bots: [withDone(done)] }), threads });
    await screen.findByText("Marketer");
    const open = threadIdsIn(botElement("bot_m"));
    const count = screen.queryByText(/^Done: /u)?.textContent ?? null;
    return { view, open, count };
  }

  it("stand in the bot's order inside their parent, subtasks without a place after them", async () => {
    expect((await rows([])).open).toEqual([
      "thr_main",
      "thr_parent",
      "thr_second",
      "thr_first",
      "thr_spawned",
    ]);
  });

  it("a parent goes to Done with its whole branch, counted once", async () => {
    const { open, count } = await rows(["thr_parent", "thr_first"]);
    expect(open).toEqual(["thr_main"]);
    expect(count).toBe(strings.done(1));
    fireEvent.click(screen.getByText(strings.done(1)));
    expect(threadIdsIn(botElement("bot_m"))).toEqual([
      "thr_main",
      "thr_parent",
      "thr_second",
      "thr_first",
      "thr_spawned",
    ]);
  });

  it("hang from the bot's line, which ends at the last open one without a Done row", async () => {
    await rows([]);
    expect(rowOf("thr_main")?.style.marginLeft).toBe("24px");
    expect(branchOf(rowOf("thr_main"))).toBe("through");
    expect(branchOf(rowOf("thr_parent"))).toBe("last");
    expect(rowOf("thr_second")?.style.marginLeft).toBe("48px");
    expect(branchOf(rowOf("thr_second"))).toBe("through");
    expect(branchOf(rowOf("thr_spawned"))).toBe("last");
  });

  it("a done sub-chat leaves its open parent and is counted on its own", async () => {
    const { open, count } = await rows(["thr_first"]);
    expect(open).toEqual(["thr_main", "thr_parent", "thr_second", "thr_spawned"]);
    expect(count).toBe(strings.done(1));
  });

  it.each([
    ["runs", { status: "active" as const }],
    ["has a question", { hasPendingInteraction: true }],
    ["failed", { status: "error" as const }],
    ["has a failed queue", { queuedWork: "failed" as const }],
  ])("a branch whose sub-thread %s stays in sight whole", async (_state, extra) => {
    const { open, count } = await rows(["thr_parent"], changed("thr_spawned", extra));
    expect(open).toEqual(["thr_main", "thr_parent", "thr_second", "thr_first", "thr_spawned"]);
    expect(count).toBeNull();
  });

  it("a sub-chat marked done on its own stays done while its sibling runs", async () => {
    const { open, count } = await rows(
      ["thr_parent", "thr_first"],
      changed("thr_spawned", { status: "active" }),
    );
    expect(open).toEqual(["thr_main", "thr_parent", "thr_second", "thr_spawned"]);
    expect(count).toBe(strings.done(1));
  });

  it("a restored sub-thread stands at the top beside its archived parent", async () => {
    const threads = [
      ...changed("thr_parent", { isArchived: true }),
      nested("thr_low", "thr_first"),
    ];
    render({
      bots: () => ({ bots: [withDone(["thr_parent", "thr_first"])] }),
      threads,
    });
    await screen.findByText("Marketer");
    // The tree ends at the archived parent: its mark is not thr_second's, and
    // thr_first counts beside it.
    expect(threadIdsIn(botElement("bot_m"))).toContain("thr_second");
    expect(screen.getByText(/^Done: /u).textContent).toBe(strings.done(2));
  });

  it("an archived sub-thread does not keep its branch open", async () => {
    const { open, count } = await rows(
      ["thr_parent"],
      changed("thr_spawned", { isArchived: true, status: "error" }),
    );
    expect(open).toEqual(["thr_main"]);
    expect(count).toBe(strings.done(1));
  });

  it("name what a gesture on them depends on, as the block shows it", async () => {
    const threads = [
      ...TREE,
      nested("thr_low", "thr_spawned"),
      nested("thr_alone", "thr_foreign"),
      nested("thr_foreign"),
    ];
    const bot = withDone(["thr_parent"], [...memberOrder, "thr_alone"]);
    const members = Object.fromEntries(
      bot.threads.map(({ threadId, ...thread }, position) => [
        threadId,
        { botId: bot.id, ...thread, position },
      ]),
    );
    function Probe() {
      const { seenOf } = useBotConversations(members, threads).of(bot);
      return <p data-testid="seen">{JSON.stringify(Object.fromEntries(seenOf))}</p>;
    }
    renderSlot({ component: Probe as never }, {} as never, {
      sidebarThreads: { projects: PROJECTS, sections: [], threads },
    });
    const shown: unknown = JSON.parse((await screen.findByTestId("seen")).textContent);
    const place = (threadId: string, completed = false) => ({
      threadId,
      assignment: `joined_${threadId}`,
      completed,
    });
    const top = (threadId: string, parentThreadId: string | null, done: boolean) => ({
      threadId,
      parentThreadId,
      branch: [place(threadId, done)],
      shownDone: done,
    });
    const noPlace = (threadId: string) => ({ threadId, assignment: null, completed: false });
    const under = (...[own, ...above]: Array<ReturnType<typeof noPlace | typeof place>>) => ({
      threadId: own!.threadId,
      parentThreadId: above[0]?.threadId ?? "thr_parent",
      branch: [own, ...above, place("thr_parent", true)],
      shownDone: true,
    });
    expect(shown).toEqual({
      thr_main: top("thr_main", null, false),
      thr_parent: top("thr_parent", null, true),
      thr_alone: top("thr_alone", "thr_foreign", false),
      thr_second: under(place("thr_second")),
      thr_first: under(place("thr_first")),
      thr_spawned: under(noPlace("thr_spawned")),
      thr_low: under(noPlace("thr_low"), noPlace("thr_spawned")),
    });
  });

  it("a hidden helper thread neither counts nor keeps its branch open", async () => {
    const { open, count } = await rows(
      ["thr_parent"],
      changed("thr_spawned", { isHidden: true, status: "error" }),
    );
    expect(open).toEqual(["thr_main"]);
    expect(count).toBe(strings.done(1));
  });

  it("a conversation of another bot inside the branch keeps its own place", async () => {
    render({
      bots: () => ({
        bots: [
          withDone(["thr_parent"], ["thr_main", "thr_parent"]),
          {
            ...withDone([], ["thr_first"]),
            id: "bot_e",
            name: "Editor",
          },
        ],
      }),
      threads: changed("thr_first", { status: "error" }),
    });
    await screen.findByText("Editor");
    expect(threadIdsIn(botElement("bot_m"))).toEqual(["thr_main"]);
    expect(threadIdsIn(botElement("bot_e"))).toEqual(["thr_first"]);
    fireEvent.click(screen.getByText(strings.done(1)));
    expect(threadIdsIn(botElement("bot_m"))).toEqual([
      "thr_main",
      "thr_parent",
      "thr_spawned",
      "thr_second",
    ]);
  });
});

describe("the owner's review of the bots block: a bot is drawn like a parent thread", () => {
  it("the chevron after the name collapses the conversations, and the choice is kept", async () => {
    const writes: unknown[] = [];
    render({
      bots: () => ({ bots: [marketer()] }),
      setPreference: (input) => {
        writes.push(input);
        return input;
      },
    });
    await screen.findByText("Marketer");
    fireEvent.click(screen.getByRole("button", { name: strings.collapse("Marketer") }));
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    await waitFor(() =>
      expect(writes).toContainEqual(
        expect.objectContaining({ key: "collapsedBots", value: ["bot_m"] }),
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: strings.expand("Marketer") }));
    expect(threadIdsIn(botElement("bot_m"))).toEqual(["thr_bot", "thr_bot_child"]);
  });

  it("shows where the keyboard is, also on the bot whose conversation is open", async () => {
    render({ bots: () => ({ bots: [marketer()] }), activeThreadId: "thr_bot" });
    await screen.findByText("Marketer");
    const classes = screen.getByRole("button", { name: strings.openBot("Marketer") }).classList;
    expect(classes).toContain("focus-visible:ring-2");
    expect(classes).toContain("ring-sidebar-ring");
    expect(classes).toContain("ring-inset");
  });

  it("changes Done and the hidden bots on hover as fast as the rows", async () => {
    render({
      bots: () => ({
        bots: [
          { ...marketer(), threads: [chat("thr_bot"), chat("thr_plain", true)] },
          { ...marketer(true), id: "bot_h", name: "Hidden", threads: [] },
        ],
      }),
    });
    await screen.findByText("Marketer");
    const summaries = [
      (await screen.findByText(strings.done(1))).closest("button")!,
      screen.getByText(strings.hiddenBots(1)).closest("button")!,
    ];
    for (const { classList } of summaries) {
      expect(classList).toContain("transition-none");
      expect(classList).not.toContain("transition-colors");
    }
  });

  it("under the name it shows the bot's role, as Bots Sidebar does", async () => {
    render({ bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Marketer");
    const role = botElement("bot_m").querySelector("[data-1ma-bot-role]");
    expect(role?.textContent).toBe("Landing pages");
  });

  it.each([false, true])("links the bot plus to its chat route (compact %s)", async (compact) => {
    const view = render({ compact, bots: () => ({ bots: [marketer()] }) });
    const link = await screen.findByRole("link", { name: strings.newConversation("Marketer") });
    expect(link.getAttribute("href")).toBe("/plugins/1ma-bots/bots/bot_m/chat");
    fireEvent.click(link);
    expect(view.inspection.navigateCalls).toContainEqual({
      method: "openUrl",
      url: link.getAttribute("href"),
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

async function openBotMenu(name: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: strings.botActions(name) }), {
    key: "Enter",
  });
  await screen.findByRole("menuitem", { name: strings.botSettings });
}

it("offers the same compose destination in the menu without workplace shortcuts", async () => {
  const view = render({ bots: () => ({ bots: [marketer()] }) });
  await screen.findByText("Marketer");
  await openBotMenu("Marketer");
  expect(
    screen.getByRole("menuitem", { name: strings.newConversationItem }).getAttribute("href"),
  ).toBe("/plugins/1ma-bots/bots/bot_m/chat");
  expect(screen.queryByRole("menuitem", { name: /separate branch|in project/i })).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: strings.newConversationItem }));
  expect(view.inspection.navigateCalls).toContainEqual({
    method: "openUrl",
    url: "/plugins/1ma-bots/bots/bot_m/chat",
  });
});

describe("the owner's review of 17.11: hiding a bot and its state at a glance", () => {
  it("Hide bot in the bot's menu hides it, and the hidden line brings it back", async () => {
    const calls: unknown[] = [];
    let bots = [marketer()];
    render({
      bots: () => ({ bots }),
      setHidden: (input) => {
        calls.push(input);
        return { ok: true };
      },
    });
    await screen.findByText("Marketer");
    await openBotMenu("Marketer");
    fireEvent.click(screen.getByRole("menuitem", { name: strings.hideBot }));
    await waitFor(() => expect(calls).toEqual([{ botId: "bot_m", hidden: true }]));
    cleanup();
    resetPreferencesSyncForTest();
    bots = [marketer(true)];
    render({
      bots: () => ({ bots }),
      setHidden: (input) => {
        calls.push(input);
        return { ok: true };
      },
    });
    fireEvent.click(await screen.findByText(strings.hiddenBots(1)));
    const row = await screen.findByText("Marketer");
    expect(row.closest("[data-1ma-bot-hidden]")).not.toBeNull();
    expect(threadIdsIn(botElement("bot_m"))).toEqual([]);
    await openBotMenu("Marketer");
    fireEvent.click(screen.getByRole("menuitem", { name: strings.showBot }));
    await waitFor(() => expect(calls).toContainEqual({ botId: "bot_m", hidden: false }));
  });
});

describe("the owner's choice of 30.11: whose thread is open, and what finished", () => {
  const read = { lastReadAt: 2 };
  const item = (id: string, overrides: Parameters<typeof makeSidebarThread>[0] = {}) =>
    makeSidebarThread({ id, projectId: "proj_app", title: id, createdAt: 5, ...overrides });

  function show(options: {
    items: ReturnType<typeof makeSidebarThread>[];
    chats: Bot["threads"];
    activeThreadId?: string;
    hidden?: boolean;
    drafts?: string[];
    folded?: boolean;
    rowStatuses?: Record<string, PluginSidebarThreadRowStatus>;
  }) {
    render({
      drafts: options.drafts,
      rowStatuses: options.rowStatuses,
      preferences: options.folded ? { collapsedBots: ["bot_m"] } : undefined,
      main: () => ({ threadId: "thr_main" }),
      threads: [...THREADS, ...options.items],
      activeThreadId: options.activeThreadId,
      bots: () => ({ bots: [{ ...marketer(options.hidden), threads: options.chats }] }),
    });
  }
  const row = () => botElement("bot_m").querySelector<HTMLElement>("[data-1ma-bot-row]")!;
  const avatar = () => botElement("bot_m").querySelector<HTMLElement>("[data-1ma-bot-avatar]")!;
  const mainRead = () => waitFor(() => expect(avatar().hasAttribute("aria-busy")).toBe(false));
  const glyphs = () =>
    Array.from(avatar().querySelectorAll("[data-thread-status-glyph]"), (glyph) =>
      glyph.getAttribute("data-thread-status-glyph"),
    );

  it.each([
    ["one of its threads", "thr_bot", true],
    ["a sub-thread under its thread", "thr_bot_child", true],
    ["a thread it marked done", "thr_done", true],
    ["a thread of no bot", "thr_plain", false],
  ])("marks the bot's row while %s is open", async (_name, activeThreadId, marked) => {
    show({
      items: [item("thr_done", read)],
      chats: [chat("thr_bot"), chat("thr_done", true)],
      activeThreadId,
    });
    await screen.findByText("Marketer");
    const open = screen.getByRole("button", { name: strings.openBot("Marketer") });
    expect(open.getAttribute("aria-current")).toBe(marked ? "true" : null);
    expect(row().classList.contains("bg-sidebar-accent")).toBe(marked);
  });

  it("keeps a hidden bot quiet, whose threads show in their projects", async () => {
    show({ items: [], chats: [chat("thr_bot")], activeThreadId: "thr_bot", hidden: true });
    fireEvent.click(await screen.findByText(strings.hiddenBots(1)));
    await screen.findByText("Marketer");
    expect(row().classList.contains("bg-sidebar-accent")).toBe(false);
    expect(glyphs()).toEqual([]);
  });

  // Owner, 02.12: the spinner sat in a white oval. Owner, 22.12: a disc painted
  // like the sidebar shows as a white circle on a hovered or selected row, so
  // the face makes room for the state instead.
  it("draws the task's state alone in a notch of the face, on no colour of its own", async () => {
    show({
      items: [item("thr_main", { status: "active", runtimeStatus: "active" })],
      chats: [chat("thr_main")],
      folded: true,
    });
    await screen.findByText("Marketer");
    await waitFor(() => expect(glyphs()).toEqual(["runtime"]));
    const badge = avatar().querySelector<HTMLElement>("[data-1ma-bot-status-badge]")!;
    expect(badge.classList.contains("size-4")).toBe(true);
    expect(badge.className).not.toMatch(/\b(pl|pr|px|bg)-/);
    expect(avatar().querySelector("svg")!.getAttribute("class")).toContain("mask-image");
  });

  it("leaves the face whole while it shows no state", async () => {
    show({ items: [item("thr_main", read)], chats: [chat("thr_main")], folded: true });
    await screen.findByText("Marketer");
    await mainRead();
    expect(glyphs()).toEqual([]);
    expect(avatar().querySelector("svg")!.getAttribute("class")).not.toContain("mask-image");
  });

  // Owner, 02.12: the new-thread button sat over the role line.
  // Owner, 02.12: the hover buttons sit beside the name, not in the middle
  // of the two lines, and only the name makes room for them.
  it("puts both hover controls beside the name and leaves the role its full width", async () => {
    show({ items: [], chats: [chat("thr_bot")] });
    await screen.findByText("Marketer");
    const insets = row().querySelectorAll<HTMLElement>(".bb-sidebar-hover-actions-inset");
    expect(insets).toHaveLength(1);
    const titleLine = insets[0]!;
    expect(titleLine.hasAttribute("data-1ma-bot-title-line")).toBe(true);
    expect(titleLine.textContent).toContain("Marketer");
    expect(titleLine.contains(row().querySelector("[data-1ma-bot-role]"))).toBe(false);
    expect(titleLine.style.getPropertyValue("--bb-sidebar-hover-actions-inset")).toBe(
      "calc(var(--spacing) * 15)",
    );
    const actions = row()
      .querySelector("[data-sidebar-row-controls]")!
      .closest<HTMLElement>("[data-sidebar-hover-actions-mobile]")!;
    // At the top, a one-line row's height, and on a phone exactly the buttons'
    // height, so the role's row does not pull them down and they do not reach
    // into the row above.
    expect(actions.className.split(" ")).toEqual(
      expect.arrayContaining([
        "top-0",
        "self-start",
        "h-[var(--bb-sidebar-row-height)]",
        "max-md:pointer-coarse:h-9",
      ]),
    );
    expect(actions.className).not.toContain("inset-y-0");
    // Without hover they always show, so they take their own room in the row.
    expect(actions.className.split(" ")).toEqual(
      expect.arrayContaining(["[@media(hover:none)]:static", "[@media(hover:none)]:shrink-0"]),
    );
    expect(actions.querySelectorAll("[data-sidebar-row-controls] :is(button, a)")).toHaveLength(2);
  });

  it("centres the hover buttons on a one-line row, whatever its height", async () => {
    render({
      main: () => ({ threadId: "thr_main" }),
      threads: THREADS,
      bots: () => ({ bots: [{ ...marketer(), role: "", threads: [chat("thr_bot")] }] }),
    });
    await screen.findByText("Marketer");
    expect(row().querySelector("[data-1ma-bot-role]")).toBeNull();
    const actions = row()
      .querySelector("[data-sidebar-row-controls]")!
      .closest<HTMLElement>("[data-sidebar-hover-actions-mobile]")!;
    expect(actions.className.split(" ")).toContain("inset-y-0");
    expect(actions.className).not.toMatch(/\b(top-0|self-start|h-\[)/);
  });

  it("leaves an unsent draft to the thread's own row, off the face", async () => {
    show({
      items: [item("thr_main", read)],
      chats: [chat("thr_main")],
      drafts: ["thr_main"],
      folded: true,
    });
    await screen.findByText("Marketer");
    await mainRead();
    expect(glyphs()).toEqual([]);
  });

  it.each([
    [
      "the main task",
      "thr_main",
      [item("thr_main", { status: "active", runtimeStatus: "active" })],
    ],
    [
      "another task",
      "thr_run",
      [item("thr_main", read), item("thr_run", { status: "active", runtimeStatus: "active" })],
    ],
  ])(
    "folded, it shows the working-draft glyph the row shows when %s works with an unsent draft",
    async (_name, drafted, items) => {
      show({ items, chats: [chat("thr_main"), chat("thr_run")], drafts: [drafted], folded: true });
      await screen.findByText("Marketer");
      await mainRead();
      await waitFor(() => expect(glyphs()).toEqual(["working-draft"]));
    },
  );

  it("folded, it skips an archived task, whose row shows no glyph", async () => {
    show({
      items: [item("thr_main", read), item("thr_old", { archivedAt: 3 })],
      chats: [chat("thr_main"), chat("thr_old")],
      folded: true,
    });
    await screen.findByText("Marketer");
    await mainRead();
    expect(glyphs()).toEqual([]);
    expect(avatar().getAttribute("title")).toBeNull();
  });

  it.each([
    ["read", read],
    ["unread", {}],
  ])("folded, it shows the work a plugin reports on another task's %s row", async (_name, seen) => {
    show({
      items: [item("thr_main"), item("thr_run", seen)],
      chats: [chat("thr_main"), chat("thr_run")],
      rowStatuses: {
        thr_run: { icon: "AiContentGenerator01", label: "Plugin running", tone: "running" },
      },
      folded: true,
    });
    await screen.findByText("Marketer");
    await mainRead();
    await waitFor(() => expect(avatar().getAttribute("title")).toBe("Plugin running"));
  });

  // Owner, 10.12.2026: the face repeated what the rows below it say. Unfolded,
  // the rows alone show the states.
  it("leaves the states to the rows while the bot is unfolded", async () => {
    show({
      items: [item("thr_main", { status: "active", runtimeStatus: "active" }), item("thr_new")],
      chats: [chat("thr_main"), chat("thr_new")],
    });
    await screen.findByText("Marketer");
    await mainRead();
    expect(glyphs()).toEqual([]);
    expect(avatar().getAttribute("aria-label")).toBe("Marketer");
  });

  // Owner, 10.12.2026: folded, the face shows the one glyph the most urgent
  // task's row would show: waiting for the owner, then a failure, then work,
  // then an unread result, then a queued message.
  it.each([
    ["every reply is read", [item("thr_main", read), item("thr_new", read)], [], null],
    [
      "the unread reply is in a thread marked done",
      [item("thr_main", read), item("thr_new")],
      [chat("thr_new", true)],
      null,
    ],
    ["the main task finished unread", [item("thr_main")], [], "unread-success"],
    [
      "another task finished unread",
      [item("thr_main", read), item("thr_new")],
      [chat("thr_new")],
      "unread-success",
    ],
    [
      "a task works while another finished unread",
      [item("thr_main"), item("thr_run", { status: "active", runtimeStatus: "active" })],
      [chat("thr_run")],
      "runtime",
    ],
    [
      "a task failed while another works",
      [
        item("thr_main", { status: "active", runtimeStatus: "active" }),
        item("thr_new", { status: "error" }),
      ],
      [chat("thr_new")],
      "unread-error",
    ],
    [
      "a task waits for the owner while another failed",
      [item("thr_main", { status: "error" }), item("thr_ask", { hasPendingInteraction: true })],
      [chat("thr_ask")],
      "waiting-for-input",
    ],
  ] satisfies [string, ReturnType<typeof makeSidebarThread>[], Bot["threads"], string | null][])(
    "folded, it shows one glyph when %s",
    async (_name, items, chats, expected) => {
      show({ items, chats: [chat("thr_main"), ...chats], folded: true });
      await screen.findByText("Marketer");
      await mainRead();
      await waitFor(() => expect(glyphs()).toEqual(expected === null ? [] : [expected]));
      if (expected !== null) {
        expect(avatar().getAttribute("title")).not.toBeNull();
        expect(avatar().getAttribute("aria-label")).toBe(
          `Marketer: ${avatar().getAttribute("title")}`,
        );
      }
    },
  );
});

describe("dragging conversations onto a bot", () => {
  it("drops on the face as first, keeping the dragged order, and on the row as last", async () => {
    const calls: unknown[] = [];
    render({
      bots: () => ({ bots: [marketer()] }),
      assign: (input) => {
        calls.push(input);
        return { botId: "bot_m", startedFromBot: false };
      },
    });
    await screen.findByText("Marketer");
    drag(["thr_plain", "thr_other"], on("first")).end();
    await waitFor(() => expect(calls).toHaveLength(2));
    drag(["thr_last"], on("last")).end();
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls).toEqual([
      { threadId: "thr_other", botId: "bot_m", place: "first", seen: null },
      { threadId: "thr_plain", botId: "bot_m", place: "first", seen: null },
      { threadId: "thr_last", botId: "bot_m", place: "last", seen: null },
    ]);
  });

  it("takes no drop until it knows whose the conversations are", async () => {
    const calls: unknown[] = [];
    const bots = () => ({ bots: [marketer()] });
    let answer = () => {};
    const membership = new Promise<void>((resolve) => (answer = resolve));
    render({
      bots,
      reads: {
        "bots.v2.forThreads": async (input) => {
          await membership;
          return readsOf(bots)["bots.v2.forThreads"](input);
        },
      },
      assign: (input) => {
        calls.push(input);
        return { botId: "bot_m", startedFromBot: false };
      },
    });
    await screen.findByText("Marketer");
    drag(["thr_bot"], on("first")).end();
    answer();
    await within(botElement("bot_m")).findByText("Creatives");
    expect(calls).toEqual([]);
    drag(["thr_bot"], on("first")).end();
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({ seen: { botId: "bot_m", assignment: "joined_thr_bot" } });
  });

  it("names the bot and the assignment each dropped conversation showed", async () => {
    const calls: unknown[] = [];
    render({
      bots: () => ({
        bots: [
          marketer(),
          { ...marketer(), id: "bot_e", name: "Editor", threads: [chat("thr_plain")] },
        ],
      }),
      assign: (input) => {
        calls.push(input);
        return { botId: "bot_e", startedFromBot: false };
      },
    });
    await screen.findByText("Editor");
    drag(["thr_bot", "thr_plain"], { botId: "bot_e", place: "last" }).end();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      {
        threadId: "thr_bot",
        botId: "bot_e",
        place: "last",
        seen: { botId: "bot_m", assignment: "joined_thr_bot" },
      },
      {
        threadId: "thr_plain",
        botId: "bot_e",
        place: "last",
        seen: { botId: "bot_e", assignment: "joined_thr_plain" },
      },
    ]);
  });

  it("shows where the drop lands while the pointer is over the bot", async () => {
    render({ bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Marketer");
    const drop = drag(["thr_plain"], on("first"));
    expect(await screen.findByText(strings.dropFirst(1))).toBeTruthy();
    drop.cancel();
    await waitFor(() => expect(screen.queryByText(strings.dropFirst(1))).toBeNull());
  });

  it("a hidden bot takes no drop", async () => {
    render({ bots: () => ({ bots: [marketer(true), { ...marketer(), id: "bot_e" }] }) });
    fireEvent.click(await screen.findByText(strings.hiddenBots(1)));
    await waitFor(() => expect(screen.getAllByText("Marketer")).toHaveLength(2));
    const places = (captured.drop as BotDrop).places().map(({ target }) => target);
    expect(places).toHaveLength(2);
    expect(places.every(({ botId }) => botId === "bot_e")).toBe(true);
  });

  it("takes a conversation dragged from a project with the mouse", async () => {
    const calls: unknown[] = [];
    render({
      bots: () => ({ bots: [marketer()] }),
      assign: (input) => {
        calls.push(input);
        return { botId: "bot_m", startedFromBot: false };
      },
    });
    const plain = await screen.findByText("Plain chat");
    const row = botElement("bot_m").querySelector("[data-1ma-bot-row]")!;
    row.getBoundingClientRect = () => new DOMRect(0, 0, 200, 32);
    row.querySelector("[data-1ma-bot-avatar]")!.getBoundingClientRect = () =>
      new DOMRect(0, 0, 32, 32);
    const move = async (clientX: number, clientY: number) => {
      await act(async () => void fireEvent.mouseMove(document, { clientX, clientY }));
    };
    const pick = async () => {
      fireEvent.mouseDown(plain, { button: 0, clientX: 5, clientY: 300 });
      await move(5, 280);
    };
    await pick();
    await move(10, 10);
    await screen.findByText(strings.dropFirst(1));
    await move(100, 10);
    await screen.findByText(strings.dropLast(1));
    await move(100, 100);
    await waitFor(() => expect(screen.queryByText(strings.dropLast(1))).toBeNull());
    fireEvent.mouseUp(document);
    await move(5, 300);
    expect(calls).toEqual([]);
    await pick();
    await move(10, 10);
    await screen.findByText(strings.dropFirst(1));
    fireEvent.mouseUp(document);
    await waitFor(() =>
      expect(calls).toEqual([
        { threadId: "thr_plain", botId: "bot_m", place: "first", seen: null },
      ]),
    );
  });
});

describe("dragging a selection that holds a sub-thread onto a bot", () => {
  it("moves the top-level conversations and leaves the sub-thread to follow its parent", async () => {
    const calls: unknown[] = [];
    render({
      bots: () => ({ bots: [{ ...marketer(), threads: [] }] }),
      assign: (input) => {
        calls.push(input);
        return { botId: "bot_m", startedFromBot: false };
      },
    });
    await screen.findByText("Marketer");
    drag(["thr_bot", "thr_bot_child", "thr_plain"], on("last")).end();
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls).toEqual([
      { threadId: "thr_bot", botId: "bot_m", place: "last", seen: null },
      { threadId: "thr_plain", botId: "bot_m", place: "last", seen: null },
    ]);
  });
});

// A server for the drop tests: it keeps the bot's order the way 1ma-bots
// binds a conversation (moved out, then put first or last), and shows it in
// the bots it reads.
function dropServer(options: {
  saveThenLose?: number;
  refuse?: number;
  listFails?: () => boolean;
  owned?: string[];
  // The call's connection drops before the server writes; the write lands
  // later, when finishLate() is called.
  loseThenSave?: number;
  // Another client assigns this conversation to the bot while the failing
  // call is in flight, before the bot is read again.
  othersAssign?: { threadId: string; place: "first" | "last" };
}) {
  const owned: string[] = [...(options.owned ?? [])];
  let call = 0;
  let late: (() => void) | null = null;
  const bind = (threadId: string, place: "first" | "last" | undefined) => {
    const at = owned.indexOf(threadId);
    if (at !== -1) owned.splice(at, 1);
    if (place === "first") owned.unshift(threadId);
    else owned.push(threadId);
  };
  const others = () => {
    if (options.othersAssign !== undefined) {
      bind(options.othersAssign.threadId, options.othersAssign.place);
    }
  };
  return {
    owned,
    finishLate: () => late?.(),
    bots: () => {
      if (options.listFails?.()) throw new Error("1ma-bots is restarting");
      return {
        bots: [
          {
            ...marketer(),
            threads: owned.map((threadId) => chat(threadId, false, false)),
          },
        ],
      };
    },
    assign: (input: unknown) => {
      call += 1;
      const { threadId, place } = input as { threadId: string; place?: "first" | "last" };
      if (call === options.refuse) {
        others();
        // A refusal reaches the client with its code, as BotsError does.
        throw Object.assign(new Error("That conversation was archived"), { code: "invalid" });
      }
      if (call === options.loseThenSave) {
        late = () => bind(threadId, place);
        others();
        throw new Error("Failed to fetch");
      }
      bind(threadId, place);
      if (call === options.saveThenLose) {
        others();
        throw new Error("The answer did not arrive");
      }
      return { botId: "bot_m", startedFromBot: false };
    },
  };
}

async function dropTwo(
  threadIds = ["thr_bot", "thr_plain"],
  place: BotDropTarget["place"] = "last",
) {
  await screen.findByText("Marketer");
  drag(threadIds, on(place)).end();
}

describe("Codex review of f6aa64f: a drop that fails partway", () => {
  it("says how many moved and offers to open the moved conversation", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ refuse: 2 });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo();
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    const [title, options] = toasts.error.mock.calls[0]!;
    expect(title).toBe(strings.partlyAssigned("Marketer", 1, 2));
    expect(options).toMatchObject({
      description: expect.stringContaining("archived"),
      action: { label: strings.open },
    });
    expect(toasts.success).not.toHaveBeenCalled();
  });
});

describe("Codex review of d2c3da0: an assignment whose answer is lost", () => {
  it("reads the bot again and reports what the server actually saved", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ saveThenLose: 2 });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo();
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    expect(toasts.success.mock.calls[0]![0]).toBe(strings.assigned("Marketer", 2));
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("does not claim the rest stayed when the bot cannot be read again either", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    let dropped = false;
    const server = dropServer({ saveThenLose: 2, listFails: () => dropped });
    render({
      bots: server.bots,
      assign: (input) => {
        dropped = true;
        return server.assign(input);
      },
    });
    await dropTwo();
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    const [title] = toasts.error.mock.calls[0]!;
    expect(title).toBe(strings.unconfirmedAssigned("Marketer", 1, 2));
    expect(title).not.toBe(strings.partlyAssigned("Marketer", 1, 2));
  });
});

describe("Codex review of 98142c5: a drop that reorders a bot's own conversations", () => {
  it("does not report success when the first move is refused and the order stays", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ refuse: 1, owned: ["keep", "thr_bot", "thr_plain"] });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo(["thr_bot", "thr_plain"], "first");
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error.mock.calls[0]![0]).toBe(strings.assignFailed("Marketer"));
    expect(server.owned).toEqual(["keep", "thr_bot", "thr_plain"]);
  });

  it("reports success when the lost answer's move is in the bot's order after all", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ saveThenLose: 2, owned: ["keep", "thr_bot", "thr_plain"] });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo(["thr_bot", "thr_plain"], "first");
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    expect(toasts.success.mock.calls[0]![0]).toBe(strings.assigned("Marketer", 2));
    expect(server.owned).toEqual(["thr_bot", "thr_plain", "keep"]);
  });
});

describe("Codex review of 7be99a2: another conversation placed on the bot before it is read again", () => {
  const other = { threadId: "thr_other", place: "last" } as const;

  it("counts a conversation from a project as moved when the bot has it, wherever it stands", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ saveThenLose: 2, owned: ["keep"], othersAssign: other });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo();
    await waitFor(() => expect(toasts.success).toHaveBeenCalled());
    expect(toasts.success.mock.calls[0]![0]).toBe(strings.assigned("Marketer", 2));
    expect(toasts.error).not.toHaveBeenCalled();
    expect(server.owned).toEqual(["keep", "thr_bot", "thr_plain", "thr_other"]);
  });

  it("reports a refusal partway as a partial move", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ refuse: 2, owned: ["keep"], othersAssign: other });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo();
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.error.mock.calls[0]![0]).toBe(strings.partlyAssigned("Marketer", 1, 2));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(server.owned).toEqual(["keep", "thr_bot", "thr_other"]);
  });

  it("does not claim a reorder failed when another conversation took the place it was put in", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({
      saveThenLose: 2,
      owned: ["keep", "thr_bot", "thr_plain"],
      othersAssign: { threadId: "thr_other", place: "first" },
    });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo(["thr_bot", "thr_plain"], "first");
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.error.mock.calls[0]![0]).toBe(strings.unconfirmedAssigned("Marketer", 1, 2));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(server.owned).toEqual(["thr_other", "thr_bot", "thr_plain", "keep"]);
  });
});

describe("Codex review of afe5c1f: a refusal is an answer, a lost connection is not", () => {
  it("reports the refusal even when another client gave the bot that conversation meanwhile", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({
      refuse: 1,
      owned: ["keep"],
      othersAssign: { threadId: "thr_plain", place: "last" },
    });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo(["thr_plain"], "first");
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    const [title, options] = toasts.error.mock.calls[0]!;
    expect(title).toBe(strings.assignFailed("Marketer"));
    expect(options).toMatchObject({ description: expect.stringContaining("archived") });
    expect(toasts.success).not.toHaveBeenCalled();
    expect(server.owned).toEqual(["keep", "thr_plain"]);
  });

  it("does not say the rest stayed while the dropped call may still be saved", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({ loseThenSave: 2, owned: ["keep"] });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo();
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    expect(toasts.error.mock.calls[0]![0]).toBe(strings.unconfirmedAssigned("Marketer", 1, 2));
    expect(toasts.success).not.toHaveBeenCalled();
    expect(server.owned).toEqual(["keep", "thr_bot"]);
    server.finishLate();
    expect(server.owned).toEqual(["keep", "thr_bot", "thr_plain"]);
  });
});

describe("Codex review of 7c540b3: a partial refusal says what moved, not where the rest is", () => {
  it("makes no claim about a conversation another client gave the bot meanwhile", async () => {
    toasts.error.mockClear();
    toasts.success.mockClear();
    const server = dropServer({
      refuse: 2,
      owned: ["keep"],
      othersAssign: { threadId: "thr_plain", place: "last" },
    });
    render({ bots: server.bots, assign: server.assign });
    await dropTwo(["thr_plain", "thr_bot"], "first");
    await waitFor(() => expect(toasts.error).toHaveBeenCalled());
    const [title, options] = toasts.error.mock.calls[0]!;
    expect(title).toBe(strings.partlyAssigned("Marketer", 1, 2));
    expect(title).toContain("Moved 1 of 2");
    expect(title).not.toMatch(/stayed|where they were/);
    expect(options).toMatchObject({
      description: expect.stringContaining("archived"),
      action: { label: strings.open },
    });
    expect(toasts.success).not.toHaveBeenCalled();
    expect(server.owned).toEqual(["thr_bot", "keep", "thr_plain"]);
  });
});

describe("bot sections", () => {
  const DEV: BotSection = { id: "sec_dev", name: "Dev" };
  const coder = (): Bot => ({
    ...marketer(),
    id: "bot_c",
    name: "Coder",
    role: "",
    sectionId: DEV.id,
    threads: [chat("thr_plain")],
  });
  const withDev = () => ({ bots: [marketer(), coder()], sections: [DEV] });
  const sectionElement = () =>
    document.querySelector<HTMLElement>(`[data-1ma-coworker-section="${DEV.id}"]`);

  it("shows the main list without a header, then each section that folds", async () => {
    const writes: unknown[] = [];
    render({
      bots: withDev,
      setPreference: (input) => {
        writes.push(input);
        return input;
      },
    });
    await screen.findByText("Coder");
    const main = document.querySelector<HTMLElement>("[data-1ma-coworker-main]");
    expect(main?.contains(botElement("bot_m"))).toBe(true);
    expect(main?.contains(botElement("bot_c"))).toBe(false);
    expect(sectionElement()?.contains(botElement("bot_c"))).toBe(true);
    expect(sectionElement()?.textContent).toContain("Dev");

    fireEvent.click(screen.getByRole("button", { name: strings.collapseSection("Dev") }));
    expect(screen.queryByText("Coder")).toBeNull();
    expect(screen.getByText("Marketer")).toBeTruthy();
    await waitFor(() =>
      expect(writes).toContainEqual(
        expect.objectContaining({ key: "collapsedBots", value: ["section:sec_dev"] }),
      ),
    );
  });

  // As in a task section: the menu takes the status's place on hover, and
  // without hover the status stands alone.
  it("folded, its status gives way to its menu instead of lying under it", async () => {
    render({
      bots: withDev,
      threads: THREADS.map((thread) =>
        thread.id === "thr_plain"
          ? makeSidebarThread({ ...thread, hasPendingInteraction: true } as Parameters<
              typeof makeSidebarThread
            >[0])
          : thread,
      ),
      preferences: { collapsedBots: ["section:sec_dev"] },
    });
    await screen.findByText("Marketer");
    const status = await waitFor(() => {
      const found = sectionElement()?.querySelector("[data-sidebar-collapsed-activity-edge]");
      expect(found).toBeTruthy();
      return found!;
    });
    expect(status.querySelector('[data-thread-status-glyph="waiting-for-input"]')).not.toBeNull();
    expect(status.classList).toContain(SIDEBAR_HOVER_ACTIONS_FADE_CLASS);
    const menu = screen
      .getByRole("button", { name: strings.sectionActions("Dev") })
      .closest(`.${SIDEBAR_HOVER_ACTIONS_CLASS}`)!;
    expect(menu.classList).toContain("[@media(hover:none)]:hidden");
    // In the row's flow, so a long name ends before it.
    expect(menu.classList).not.toContain("absolute");
    expect(
      menu.parentElement!.querySelector(
        ':scope > .hidden [data-thread-status-glyph="waiting-for-input"]',
      ),
    ).not.toBeNull();
  });

  it("shows a section that has no bots yet", async () => {
    render({ bots: () => ({ bots: [marketer()], sections: [DEV] }) });
    await screen.findByText("Marketer");
    expect(sectionElement()?.textContent).toContain("Dev");
  });

  it("creates a section from the + of the header", async () => {
    const created: unknown[] = [];
    render({
      bots: withDev,
      writes: {
        "bots.v2.createSection": (input) => {
          created.push(input);
          return { id: "sec_ads", name: "Ads" };
        },
      },
    });
    await screen.findByText("Coder");
    fireEvent.keyDown(screen.getByRole("button", { name: strings.add }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: strings.newSection }));
    const dialog = await screen.findByRole("dialog", { name: strings.newSection });
    const name = await screen.findByRole("textbox", { name: strings.sectionName });
    fireEvent.click(screen.getByRole("button", { name: strings.createSection }));
    expect(await screen.findByText(strings.sectionNameEmpty)).toBeTruthy();
    fireEvent.change(name, { target: { value: "  Ads " } });
    fireEvent.click(screen.getByRole("button", { name: strings.createSection }));
    await waitFor(() => expect(created).toEqual([{ name: "Ads" }]));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
  });

  it("keeps the dialog open with the reason when the section is not created", async () => {
    render({
      bots: withDev,
      writes: {
        "bots.v2.createSection": () => {
          throw new Error("There can be at most 100 sections.");
        },
      },
    });
    await screen.findByText("Coder");
    fireEvent.keyDown(screen.getByRole("button", { name: strings.add }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: strings.newSection }));
    fireEvent.change(await screen.findByRole("textbox", { name: strings.sectionName }), {
      target: { value: "Ads" },
    });
    fireEvent.click(screen.getByRole("button", { name: strings.createSection }));
    expect(await screen.findByText(/at most 100 sections/)).toBeTruthy();
    expect(screen.getByRole("dialog", { name: strings.newSection })).toBeTruthy();
  });

  it("renames and removes a section from its menu", async () => {
    const calls: unknown[] = [];
    render({
      bots: withDev,
      writes: {
        "bots.v2.renameSection": (input) => {
          calls.push(["rename", input]);
          return { ok: true };
        },
        "bots.v2.removeSection": (input) => {
          calls.push(["remove", input]);
          return { ok: true };
        },
      },
    });
    await screen.findByText("Coder");
    const menu = () =>
      fireEvent.keyDown(screen.getByRole("button", { name: strings.sectionActions("Dev") }), {
        key: "Enter",
      });
    menu();
    fireEvent.click(await screen.findByRole("menuitem", { name: strings.renameSection }));
    const name = await screen.findByRole("textbox", { name: strings.sectionName });
    expect((name as HTMLInputElement).value).toBe("Dev");
    fireEvent.change(name, { target: { value: "Engineering" } });
    fireEvent.click(screen.getByRole("button", { name: strings.saveSection }));
    await waitFor(() =>
      expect(calls).toEqual([["rename", { sectionId: "sec_dev", name: "Engineering" }]]),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    menu();
    fireEvent.click(await screen.findByRole("menuitem", { name: strings.removeSection }));
    await screen.findByText(strings.removeSectionDescription("Dev"));
    fireEvent.click(screen.getByRole("button", { name: strings.removeSectionConfirm }));
    await waitFor(() => expect(calls).toContainEqual(["remove", { sectionId: "sec_dev" }]));
  });

  it("keeps the + a new-coworker button while 1ma-bots has no sections", async () => {
    render({ bots: () => ({ bots: [marketer()] }) });
    await screen.findByText("Marketer");
    expect(screen.getByRole("button", { name: strings.newBot })).toBeTruthy();
    expect(screen.queryByRole("button", { name: strings.add })).toBeNull();
  });
});

// Real keyboard drags (KeyboardSensor) with the row geometry set by hand.
it.each([false, true])(
  "moves a bot from the keyboard to the first empty section below, threads open: %s",
  async (expanded) => {
    const arrange = vi.fn((_input: unknown) => ({ ok: true }));
    const extra = Array.from({ length: 3 }, (_, i) =>
      makeSidebarThread({
        id: `thr_extra${i}`,
        title: `Extra ${i}`,
        projectId: "proj_app",
        createdAt: 4 + i,
      }),
    );
    render({
      bots: () => ({
        bots: [
          {
            ...marketer(),
            threads: expanded ? [chat("thr_bot"), ...extra.map(({ id }) => chat(id))] : [],
          },
        ],
        sections: [
          { id: "first", name: "First empty" },
          { id: "second", name: "Second empty" },
        ],
      }),
      threads: [...THREADS, ...extra],
      writes: { "bots.v2.arrange": arrange },
    });
    await screen.findByText("First empty");
    const bot = botElement("bot_m");
    if (expanded) expect(threadIdsIn(bot).length).toBeGreaterThan(2);
    const row = bot.querySelector<HTMLElement>("[data-1ma-bot-row]")!;
    const main = bot.closest<HTMLElement>("[data-1ma-coworker-main]")!;
    const first = document.querySelector<HTMLElement>('[data-1ma-coworker-section="first"]')!;
    const second = document.querySelector<HTMLElement>('[data-1ma-coworker-section="second"]')!;
    const botHeight = expanded ? 150 : 40;
    bot.getBoundingClientRect = main.getBoundingClientRect = () =>
      new DOMRect(0, 0, 240, botHeight);
    row.getBoundingClientRect = () => new DOMRect(0, 0, 240, 40);
    first.getBoundingClientRect = () => new DOMRect(0, botHeight + 2, 240, 28);
    second.getBoundingClientRect = () => new DOMRect(0, botHeight + 32, 240, 28);
    row.focus();
    const press = async (code: string) => {
      await act(async () => {
        fireEvent.keyDown(row, { code });
      });
    };
    await press("Space");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await press("ArrowDown");
    await press("Space");
    await waitFor(() => expect(arrange).toHaveBeenCalledTimes(1));
    expect(arrange.mock.calls[0]?.[0]).toMatchObject({
      arrangement: {
        bots: [{ botId: "bot_m", sectionId: "first" }],
      },
    });
  },
);

it.each(["empty main", "another bot"])("drops a bot from the keyboard on %s", async (target) => {
  const arrange = vi.fn((_input: unknown) => ({ ok: true }));
  const inSection = target === "empty main";
  const entry = (id: string, name: string) => ({
    ...marketer(),
    id,
    name,
    sectionId: "dest",
    threads: [],
  });
  render({
    bots: () => ({
      bots: [
        { ...marketer(), threads: [], sectionId: inSection ? "dest" : null },
        ...(inSection ? [] : [entry("bot_b", "Builder"), entry("bot_c", "Cook")]),
      ],
      sections: [{ id: "dest", name: "Destination" }],
    }),
    writes: { "bots.v2.arrange": arrange },
  });
  await screen.findByText("Destination");
  const bot = botElement("bot_m");
  const row = bot.querySelector<HTMLElement>("[data-1ma-bot-row]")!;
  const main = document.querySelector<HTMLElement>("[data-1ma-coworker-main]")!;
  const section = document.querySelector<HTMLElement>('[data-1ma-coworker-section="dest"]')!;
  const rect = (y: number, height: number) => () => new DOMRect(0, y, 240, height);
  bot.getBoundingClientRect = row.getBoundingClientRect = rect(inSection ? 62 : 0, 40);
  main.getBoundingClientRect = inSection
    ? () => new DOMRect(0, 0, 240, main.firstElementChild ? 28 : 0)
    : rect(0, 40);
  section.getBoundingClientRect = inSection ? rect(32, 70) : rect(42, 112);
  if (!inSection) {
    botElement("bot_b").getBoundingClientRect = rect(72, 40);
    botElement("bot_c").getBoundingClientRect = rect(114, 40);
  }
  row.focus();
  const press = async (code: string) => {
    await act(async () => {
      fireEvent.keyDown(row, { code });
    });
  };
  await press("Space");
  await new Promise((resolve) => setTimeout(resolve, 20));
  if (inSection) {
    expect(screen.getByText(strings.outOfSections)).toBeTruthy();
    await press("ArrowUp");
    await press("ArrowUp");
  } else {
    await press("ArrowDown");
  }
  await press("Space");
  await waitFor(() => expect(arrange).toHaveBeenCalledTimes(1));
  expect(arrange.mock.calls[0]?.[0]).toMatchObject({
    arrangement: {
      bots: inSection
        ? [{ botId: "bot_m", sectionId: null }]
        : [
            { botId: "bot_m", sectionId: "dest" },
            { botId: "bot_b", sectionId: "dest" },
            { botId: "bot_c", sectionId: "dest" },
          ],
    },
  });
});

describe("a bot's open conversations", () => {
  const ids = Array.from({ length: 7 }, (_, index) => `thr_c${index}`);
  const threads = [...ids, "thr_c_done"].map((id, index) =>
    makeSidebarThread({
      id,
      projectId: "proj_app",
      title: id,
      createdAt: 100 - index,
      latestAttentionAt: 100 - index,
      lastReadAt: 100 - index,
    }),
  );
  const bot: Bot = {
    ...marketer(),
    threads: [...ids.map((id) => chat(id)), chat("thr_c_done", true)],
  };

  it("stop at the threads-per-project limit with a Show more row", async () => {
    render({ bots: () => ({ bots: [bot] }), threads });
    await screen.findByText("Marketer");
    const more = await within(botElement("bot_m")).findByRole("button", {
      name: "Show 2 more",
    });
    expect(threadIdsIn(botElement("bot_m"))).toEqual(ids.slice(0, 5));
    expect(screen.getByText(/^Done: /u).textContent).toBe(strings.done(1));
    fireEvent.click(more);
    await within(botElement("bot_m")).findByRole("button", { name: "Show less" });
    expect(threadIdsIn(botElement("bot_m"))).toEqual(ids);
  });

  it("open below the ones already shown when a lower one works", async () => {
    const lowest = ids[6]!;
    render({
      bots: () => ({ bots: [bot] }),
      threads: threads.map((thread) =>
        thread.id === lowest
          ? { ...thread, status: "active" as const, runtimeStatus: "active" as const }
          : thread,
      ),
      preferences: { chronologicalSort: "created" },
    });
    await screen.findByText("Marketer");
    const more = await within(botElement("bot_m")).findByRole("button", {
      name: "Show 2 more",
    });
    expect(threadIdsIn(botElement("bot_m"))).toEqual(ids.slice(0, 5));
    expect(more.querySelector('[data-thread-status-glyph="runtime"]')).not.toBeNull();
    fireEvent.click(more);
    await within(botElement("bot_m")).findByRole("button", { name: "Show less" });
    expect(threadIdsIn(botElement("bot_m"))).toEqual(ids);
  });

  it("mark Show N more for a draft in a lower one", async () => {
    render({ bots: () => ({ bots: [bot] }), threads, drafts: [ids[5]!] });
    await screen.findByText("Marketer");
    const more = await within(botElement("bot_m")).findByRole("button", {
      name: "Show 2 more",
    });
    await waitFor(() =>
      expect(more.querySelector('[data-thread-status-glyph="draft"]')).not.toBeNull(),
    );
  });

  it("hang from the bot's line down to Done, which ends it", async () => {
    render({ bots: () => ({ bots: [bot] }), threads });
    await screen.findByText("Marketer");
    const more = await within(botElement("bot_m")).findByRole("button", {
      name: "Show 2 more",
    });
    for (const id of ids.slice(0, 5)) {
      expect(rowOf(id)?.style.marginLeft).toBe("24px");
      expect(branchOf(rowOf(id))).toBe("through");
    }
    expect(more.style.marginLeft).toBe("24px");
    expect(branchOf(more)).toBe("through");
    const done = screen.getByText(/^Done: /u).closest("button");
    expect(done?.style.marginLeft).toBe("24px");
    expect(done?.style.paddingLeft).toBe("8px");
    expect(branchOf(done)).toBe("last");
    fireEvent.click(done!);
    expect(branchOf(done)).toBe("through");
    expect(branchOf(rowOf("thr_c_done"))).toBe("last");
    expect(botElement("bot_m").querySelector("[data-sidebar-tree-line]")).toBeNull();
  });

  it("show them all at 0", async () => {
    render({ bots: () => ({ bots: [bot] }), threads, preferences: { threadsPerProject: 0 } });
    await screen.findByText("Marketer");
    await screen.findByText("thr_c6");
    expect(threadIdsIn(botElement("bot_m"))).toEqual(ids);
    expect(document.querySelector("[data-sidebar-show-more-threads]")).toBeNull();
  });
});
