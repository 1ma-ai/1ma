// @vitest-environment jsdom
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StrictMode } from "react";
import { toast } from "sonner";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useComposer } from "@get-bb/plugin-sdk/app";
import { loadPluginApp, renderSlot, type RenderSlotOptions } from "@get-bb/plugin-sdk/testing/app";
import { lookOf } from "./src/avatar.js";
import {
  botsRpc,
  type BotDetail,
  type BotMember,
  type BotSummary,
  type Look,
  type RoutineDetail,
  type RoutineEvents,
  type RoutineSummary,
} from "./src/contract.js";
import { BotsPanel, parseCapabilities, parseRoute } from "./src/ui/bot-pages.js";
import { strings } from "./strings.js";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
// jsdom has no ResizeObserver; the shared checkbox measures itself with one inside a form.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
afterEach(cleanup);

const appearance = { shape: "circle", face: "calm", color: "#7c6cf0" } as const;

function bot(id: string, name: string): BotSummary {
  return { id, name, role: "", appearance, capabilities: [], hidden: false };
}

function membersOf(
  botId: string,
  threadIds: readonly string[],
  done: readonly string[] = [],
  startedFromBot = true,
): Map<string, BotMember> {
  return new Map(
    threadIds.map((threadId, position) => [
      threadId,
      {
        botId,
        position,
        startedFromBot,
        completed: done.includes(threadId),
        assignment: `joined_${threadId}`,
      },
    ]),
  );
}

const membersFor = (members: ReadonlyMap<string, BotMember>, input: unknown) =>
  Object.fromEntries(
    botsRpc["bots.v2.forThreads"].input
      .parse(input)
      .keys.map((key) => [key, members.get(key) ?? null]),
  );

// The routines a call asks for: one bot's when it names one.
const ofBot = (shown: RoutineSummary[]) => (input: unknown) => {
  const { botId } = botsRpc["bots.v2.routines"].input.parse(input);
  const own = shown.filter((each) => botId === undefined || each.botId === botId);
  return { routines: own, total: own.length };
};

async function threadRow(
  threadId: string,
  bots: BotSummary[],
  members: ReadonlyMap<string, BotMember>,
  text = "",
) {
  const app = await loadPluginApp(() => import("./app.js"));
  const registration = app.threadInfoRows.find((row) => row.id === "thread-bot")!;
  return renderSlot(
    registration,
    { threadId, projectId: "proj_1", environment: null },
    {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.list": () => ({ bots }),
        "bots.v2.forThreads": (input) => membersFor(members, input),
        "bots.v2.instructions": (input) => ({
          text: `${botsRpc["bots.v2.instructions"].input.parse(input).botId}: ${text}`,
        }),
        "bots.v2.assign": () => ({ botId: null, startedFromBot: false }),
      },
    },
  );
}

describe("the thread's bot row", () => {
  it("shows a conversation bound later like any other, without a copy to continue in", async () => {
    await threadRow(
      "thr_old",
      [bot("bot_a", "Marketer")],
      membersOf("bot_a", ["thr_old"], [], false),
    );
    await screen.findByText("Marketer");
    expect(screen.getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Marketer",
      strings.threadBot.preview,
    ]);
  });

  it.each([
    ["Editor", "bot_b"],
    [strings.threadBot.none, null],
  ])("names the assignment it shows when it assigns to %s", async (choice, botId) => {
    const view = await threadRow(
      "thr_a",
      [bot("bot_a", "Marketer"), bot("bot_b", "Editor")],
      membersOf("bot_a", ["thr_a"]),
    );
    fireEvent.keyDown(await screen.findByRole("button", { name: "Marketer" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: choice }));
    await waitFor(() =>
      expect(view.inspection.rpcCalls).toContainEqual(
        expect.objectContaining({
          method: "bots.v2.assign",
          input: { threadId: "thr_a", botId, seen: { botId: "bot_a", assignment: "joined_thr_a" } },
        }),
      ),
    );
  });

  it("previews the instructions this bot's agents get", async () => {
    await threadRow(
      "thr_a",
      [bot("bot_a", "Marketer"), bot("bot_b", "Analyst")],
      new Map([...membersOf("bot_a", ["thr_a"]), ...membersOf("bot_b", ["thr_b"])]),
      "Write a short brief.",
    );
    const preview = await screen.findByRole("button", { name: strings.threadBot.preview });
    expect(preview.className.split(" ")).toContain("rounded-sm");
    expect(preview.className.split(" ")).not.toContain("rounded-md");
    fireEvent.click(preview);
    const dialog = await screen.findByRole("dialog", {
      name: strings.threadBot.instructionsFrom("Marketer"),
    });
    await waitFor(() => expect(dialog.textContent).toContain("bot_a: Write a short brief."));
  });
});

describe("bot page helpers", () => {
  it("work areas are trimmed, lower-cased and unique", () => {
    expect(parseCapabilities(" Dev, marketing ,dev,, Accounting")).toEqual([
      "dev",
      "marketing",
      "accounting",
    ]);
  });

  it("routes the list, a new bot, a bot and its new conversation", () => {
    expect(parseRoute("")).toEqual({ page: "list" });
    expect(parseRoute("new")).toEqual({ page: "new" });
    expect(parseRoute("bot_1")).toEqual({ page: "edit", botId: "bot_1" });
    expect(parseRoute("bot_1/chat")).toEqual({ page: "chat", botId: "bot_1" });
    expect(parseRoute("routines")).toEqual({ page: "routines", botId: null });
    expect(parseRoute("routines/bot_1")).toEqual({ page: "routines", botId: "bot_1" });
    expect(parseRoute("routine/rtn_1")).toEqual({ page: "routine", routineId: "rtn_1" });
  });
});

describe("the bot page", () => {
  it("names what happened in the activity in words, not by its code", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const detail: BotDetail = {
      ...bot("bot_1", "Marketer"),
      reach: null,
      conversations: 0,
      instructions: "",
      memory: "",
      memorySha256: "",
      defaults: null,
      newChat: {},
      start: {},
      revision: 1,
    };
    renderSlot(panel, { subPath: "bot_1" } as never, {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.get": () => detail,
        "bots.v2.list": () => ({ bots: [] }),
        "bots.v1.events": () => ({
          events: [
            { id: 1, at: 0, kind: "bot.created", actor: { kind: "owner", id: null }, detail: {} },
            { id: 2, at: 0, kind: "future.kind", actor: { kind: "owner", id: null }, detail: {} },
          ],
        }),
      },
    });
    await screen.findByText((text) => text.includes(strings.activity.kinds["bot.created"]!));
    expect(screen.queryByText((text) => text.includes("bot.created"))).toBeNull();
    expect(screen.getByText((text) => text.includes("future.kind"))).toBeTruthy();
  });

  it("keeps unsaved edits when the bot changes elsewhere and says so", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    let detail: BotDetail = {
      ...bot("bot_1", "Marketer"),
      reach: null,
      conversations: 0,
      instructions: "Write posts.",
      memory: "",
      memorySha256: "",
      defaults: null,
      newChat: {},
      start: {},
      revision: 1,
    };
    const view = renderSlot(panel, { subPath: "bot_1" } as never, {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.get": () => detail,
        "bots.v2.list": () => ({ bots: [] }),
        "bots.v1.events": () => ({ events: [] }),
      },
    });
    const field = await screen.findByLabelText(strings.fields.instructions);
    fireEvent.change(field, { target: { value: "Write short posts." } });
    detail = { ...detail, memory: "- a fact", revision: 2 };
    await view.behavior.experimental_invalidateRpc(null);
    await screen.findByText(strings.changedElsewhere);
    expect(screen.getByLabelText<HTMLTextAreaElement>(strings.fields.instructions).value).toBe(
      "Write short posts.",
    );
  });
});

const detailOf = (sectionId: string | null, look?: Look): BotDetail => ({
  ...bot("bot_1", "Marketer"),
  ...(look && { look }),
  sectionId,
  reach: null,
  conversations: 0,
  instructions: "Write posts.",
  memory: "",
  memorySha256: "",
  defaults: null,
  newChat: {},
  start: {},
  revision: 1,
});
const SECTIONS = [
  { id: "sec_ads", name: "Ads" },
  { id: "sec_dev", name: "Dev" },
];

async function openPage(
  read: () => BotDetail,
  sections: () => typeof SECTIONS = () => SECTIONS,
  bots: BotSummary[] = [],
) {
  const app = await loadPluginApp(() => import("./app.js"));
  const panel = app.navPanels.find((item) => item.id === "bots")!;
  const updates: Record<string, unknown>[] = [];
  const view = renderSlot(panel, { subPath: "bot_1" } as never, {
    pluginId: "1ma-bots",
    rpc: {
      "bots.v2.get": () => read(),
      "bots.v2.list": () => ({ bots, sections: sections() }),
      "bots.v1.events": () => ({ events: [] }),
      "bots.v2.routines": () => ({ routines: [], total: 0 }),
      "bots.v2.update": (input: unknown) => {
        updates.push(input as Record<string, unknown>);
        return read();
      },
    },
  });
  const select = await screen.findByLabelText<HTMLSelectElement>(strings.fields.section);
  await waitFor(() => expect(select.options).toHaveLength(sections().length + 1));
  return { view, updates, select };
}

describe("removing a bot", () => {
  it("warns about GitHub webhooks that stayed, then leaves the page", async () => {
    vi.mocked(toast.warning).mockClear();
    const left = [
      { repo: "acme/site", reason: "Not Found" },
      { repo: "acme/site", reason: "Server Error" },
    ];
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const view = renderSlot(panel, { subPath: "bot_1" } as never, {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.get": () => detailOf(null),
        "bots.v2.list": () => ({ bots: [], sections: SECTIONS }),
        "bots.v1.events": () => ({ events: [] }),
        "bots.v2.routines": () => ({ routines: [], total: 0 }),
        "bots.v1.remove": () => ({ ok: true, left }),
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: strings.remove }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: strings.remove }));
    await waitFor(() =>
      expect(vi.mocked(toast.warning)).toHaveBeenCalledWith(
        strings.routines.events.githubLeft(left),
      ),
    );
    expect(String(vi.mocked(toast.warning).mock.calls[0]![0])).toContain("in acme/site.");
    await waitFor(() =>
      expect(view.inspection.navigateCalls.at(-1)).toMatchObject({ method: "toPluginPanel" }),
    );
  });
});

describe("the bot page's section", () => {
  it("moves the bot to the section chosen here", async () => {
    const { updates, select } = await openPage(() => detailOf("sec_ads"));
    expect(select.value).toBe("sec_ads");
    fireEvent.change(select, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ sectionId: null });
  });

  it("does not put back a bot the sidebar moved meanwhile", async () => {
    let detail = detailOf("sec_ads");
    const { view, updates, select } = await openPage(() => detail);
    fireEvent.change(screen.getByLabelText(strings.fields.instructions), {
      target: { value: "Write short posts." },
    });
    detail = detailOf("sec_dev");
    await view.behavior.experimental_invalidateRpc(null);
    await waitFor(() => expect(select.value).toBe("sec_dev"));
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).not.toHaveProperty("sectionId");
  });

  it("keeps the bot where it is when the section chosen here is deleted before saving", async () => {
    let sections = SECTIONS;
    const { view, updates, select } = await openPage(
      () => detailOf(null),
      () => sections,
    );
    fireEvent.change(select, { target: { value: "sec_dev" } });
    fireEvent.change(screen.getByLabelText(strings.fields.instructions), {
      target: { value: "Write short posts." },
    });
    sections = [SECTIONS[0]!];
    await view.behavior.experimental_invalidateRpc(null);
    await waitFor(() => expect(select.value).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ instructions: "Write short posts." });
    expect(updates[0]).not.toHaveProperty("sectionId");
  });
});

describe("the bot page's controls", () => {
  const classesOf = (element: HTMLElement) => element.className.split(" ");

  it("draws its checkboxes with the shared checkbox, and a click on a label still changes its value", async () => {
    const { updates } = await openPage(
      () => detailOf(null),
      () => SECTIONS,
      [bot("bot_1", "Marketer"), bot("bot_2", "Analyst")],
    );
    const hide = await screen.findByRole("checkbox", { name: strings.hide });
    const all = await screen.findByRole("checkbox", { name: strings.reach.all });
    for (const box of [hide, all]) {
      expect(box.tagName).toBe("BUTTON");
      expect(classesOf(box)).toContain("rounded-sm");
      expect(classesOf(box)).toContain("shadow-xs");
    }
    fireEvent.click(screen.getByText(strings.hide));
    expect(hide.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByText(strings.reach.all));
    const analyst = await screen.findByRole("checkbox", { name: /Analyst/ });
    expect(analyst.tagName).toBe("BUTTON");
    expect(analyst.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByText("Analyst"));
    expect(analyst.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ hidden: true, reach: [] });
  });

  it("gives its text actions in a line the small corner", async () => {
    await openPage(() => detailOf(null));
    const showAll = await screen.findByRole("button", { name: strings.routines.showAll });
    expect(classesOf(showAll)).toContain("rounded-sm");
    expect(classesOf(showAll)).not.toContain("rounded-md");
  });

  it("styles every text action of the plugin through the one shared class", () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "src/ui");
    const sources = readdirSync(dir)
      .filter((file) => file.endsWith(".tsx"))
      .map((file) => readFileSync(path.join(dir, file), "utf8"));
    const links = sources.flatMap((source) => source.match(/variant="link"/g) ?? []);
    const shared = sources.flatMap(
      (source) => source.match(/variant="link"[^>]*className=\{[^}]*\bTEXT_ACTION_CLASS\b/g) ?? [],
    );
    expect(links.length).toBeGreaterThan(0);
    expect(shared).toHaveLength(links.length);
  });
});

describe("the bot page's goal", () => {
  it("shows the goal and saves it trimmed, or empty when cleared", async () => {
    const { updates } = await openPage(() => ({ ...detailOf(null), goal: "100 leads" }));
    const field = screen.getByLabelText<HTMLTextAreaElement>(strings.fields.goal);
    expect(field.value).toBe("100 leads");
    fireEvent.change(field, { target: { value: "  200 leads by March  " } });
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ goal: "200 leads by March" });
    fireEvent.change(field, { target: { value: " " } });
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(2));
    expect(updates[1]).toMatchObject({ goal: "" });
  });
});

describe("Assign to bot in a thread's menu", () => {
  const thread = { id: "thr_1", parentThreadId: null, archivedAt: null } as never;

  it("offers every bot, marks the current one and can take the thread out", async () => {
    const { assignToBotAction } = await import("./src/ui/assign-action.js");
    const assign = vi.fn();
    const data = {
      bots: [bot("bot_a", "Marketer"), bot("bot_b", "Accountant")],
      members: membersOf("bot_a", ["thr_1"], [], false),
      assign,
    };
    const item = assignToBotAction.item({ thread, data } as never)!;
    expect(item.choices!.items.map((choice) => [choice.id, choice.selected ?? false])).toEqual([
      ["bot_a", true],
      ["bot_b", false],
      ["none", false],
    ]);
    await item.run({ value: "bot_b" } as never);
    await item.run({ value: "none" } as never);
    const seen = { botId: "bot_a", assignment: "joined_thr_1" };
    expect(assign.mock.calls).toEqual([
      ["thr_1", "bot_b", seen],
      ["thr_1", null, seen],
    ]);
    const other = { id: "thr_2", parentThreadId: null, archivedAt: null } as never;
    await assignToBotAction
      .item({ thread: other, data } as never)!
      .run({ value: "bot_a" } as never);
    expect(assign).toHaveBeenLastCalledWith("thr_2", "bot_a", null);
  });

  it("names the assignment it shows in the request", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const action = app.threadActions.find(({ id }) => id === "assign-to-bot")!;
    function Probe() {
      const data = action.useData!({ threadIds: ["thr_1"] } as never);
      const item = action.item({ thread, data } as never);
      return (
        <button onClick={() => void item?.run({ value: "none" } as never)}>{item?.label}</button>
      );
    }
    const view = renderSlot({ component: Probe as never }, {} as never, {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.list": () => ({ bots: [bot("bot_a", "Marketer")] }),
        "bots.v2.forThreads": (input) => membersFor(membersOf("bot_a", ["thr_1"]), input),
        "bots.v2.assign": () => ({ botId: null, startedFromBot: false }),
      },
    });
    fireEvent.click(await screen.findByText(strings.threadBot.choose));
    await waitFor(() =>
      expect(view.inspection.rpcCalls).toContainEqual(
        expect.objectContaining({
          method: "bots.v2.assign",
          input: {
            threadId: "thr_1",
            botId: null,
            place: "last",
            seen: { botId: "bot_a", assignment: "joined_thr_1" },
          },
        }),
      ),
    );
  });

  it("is absent for child conversations and when there are no bots", async () => {
    const { assignToBotAction } = await import("./src/ui/assign-action.js");
    const data = {
      bots: [bot("bot_a", "Marketer")],
      members: new Map(),
      assign: async () => undefined,
    };
    expect(
      assignToBotAction.item({
        thread: { id: "c", parentThreadId: "p", archivedAt: null },
        data,
      } as never),
    ).toBeNull();
    expect(assignToBotAction.item({ thread, data: { ...data, bots: [] } } as never)).toBeNull();
  });
});

describe("bot conversation menu", () => {
  const thread = { id: "thr_b", parentThreadId: null, archivedAt: null };
  const members = membersOf("bot_a", ["thr_a", "thr_b", "thr_c"], ["thr_b"]);
  const row = (id: string, parentThreadId: string | null = null, state = {}) => ({
    id,
    parentThreadId,
    isArchived: false,
    isHidden: false,
    status: "idle",
    hasPendingInteraction: false,
    queuedWork: "none",
    ...state,
  });
  const rowsOf = (threads: ReturnType<typeof row>[]) =>
    new Map(threads.map((thread) => [thread.id, thread]));
  async function moveToTop(
    threads: ReturnType<typeof row>[],
    threadId = thread.id,
    of: ReadonlyMap<string, BotMember> = members,
  ) {
    const app = await loadPluginApp(() => import("./app.js"));
    const move = { mutate: vi.fn() };
    const item = app.threadActions
      .find((action) => action.id === "move-to-top")!
      .item({
        thread: { ...thread, id: threadId },
        data: { members: of, move, rows: rowsOf(threads) },
      } as never);
    return { item, move };
  }
  const seen = (threadId: string, above: string[] = [], done: string[] = []) => ({
    threadId,
    parentThreadId: above[0] ?? null,
    branch: [threadId, ...above].map((id) => ({
      threadId: id,
      assignment: id === "thr_spawned" ? null : `joined_${id}`,
      completed: done.includes(id),
    })),
  });
  const toTop = (thread: ReturnType<typeof seen>, shownDone = false) => ({
    botId: "bot_a",
    thread: { ...thread, shownDone },
  });
  it("moves the selected conversation ahead of the others", async () => {
    const { item, move } = await moveToTop([row("thr_a"), row("thr_b"), row("thr_c")], "thr_c");
    await item!.run({} as never);
    expect(move.mutate).toHaveBeenCalledExactlyOnceWith(toTop(seen("thr_c")));
    expect((await moveToTop([row("thr_project")], "thr_project")).item).toBeNull();
  });
  it("names the parent in bb of a conversation it moves, outside the bot too", async () => {
    const tree = [row("thr_a"), row("thr_b"), row("thr_c", "thr_elsewhere"), row("thr_elsewhere")];
    const { item, move } = await moveToTop(tree, "thr_c");
    await item!.run({} as never);
    expect(move.mutate).toHaveBeenCalledExactlyOnceWith(
      toTop({ ...seen("thr_c"), parentThreadId: "thr_elsewhere" }),
    );
  });
  it("offers Move to top among the conversations under the same parent", async () => {
    const tree = [row("thr_a"), row("thr_b", "thr_a"), row("thr_c", "thr_a")];
    const open = membersOf("bot_a", ["thr_a", "thr_b", "thr_c"]);
    expect((await moveToTop(tree, "thr_b", open)).item).toBeNull();
    const { item, move } = await moveToTop(tree, "thr_c", open);
    await item!.run({} as never);
    expect(move.mutate).toHaveBeenCalledExactlyOnceWith(toTop(seen("thr_c", ["thr_a"])));
    expect((await moveToTop(tree, "thr_a", open)).item).toBeNull();
  });
  it("offers Move to top only when it changes the place in its group of the tree", async () => {
    const tree = [row("thr_a"), row("thr_b"), row("thr_c")];
    // thr_b is the only done one and stands first in Done.
    expect((await moveToTop(tree, "thr_b")).item).toBeNull();
    const doneFirst = membersOf("bot_a", ["thr_b", "thr_a", "thr_c"], ["thr_b", "thr_c"]);
    expect((await moveToTop(tree, "thr_a", doneFirst)).item).toBeNull();
    const { item, move } = await moveToTop(tree, "thr_c", doneFirst);
    await item!.run({} as never);
    expect(move.mutate).toHaveBeenCalledExactlyOnceWith(toTop(seen("thr_c", [], ["thr_c"]), true));
  });
  it("counts a done conversation kept open by its sub-thread among the open ones", async () => {
    const tree = [row("thr_a"), row("thr_b"), row("thr_c"), row("thr_low", "thr_b")];
    expect((await moveToTop(tree, "thr_b")).item).toBeNull();
    const working = [...tree.slice(0, 3), row("thr_low", "thr_b", { status: "active" })];
    const { item, move } = await moveToTop(working, "thr_b");
    await item!.run({} as never);
    expect(move.mutate).toHaveBeenCalledExactlyOnceWith(toTop(seen("thr_b", [], ["thr_b"])));
  });
  it.each([{ isArchived: true }, { isHidden: true }])(
    "a working sub-thread the list does not show (%o) keeps no done conversation open",
    async (state) => {
      const low = row("thr_low", "thr_b", { status: "active", ...state });
      const tree = [row("thr_a"), row("thr_b"), row("thr_c"), low];
      expect((await moveToTop(tree, "thr_b")).item).toBeNull();
    },
  );
  it.each([{ isArchived: true }, { isHidden: true }])(
    "does not count a conversation the list does not show (%o) as the top",
    async (state) => {
      const tree = [row("thr_a", null, state), row("thr_b", "thr_a"), row("thr_c")];
      const open = membersOf("bot_a", ["thr_a", "thr_b", "thr_c"]);
      expect((await moveToTop(tree, "thr_b", open)).item).toBeNull();
      const { item, move } = await moveToTop(tree, "thr_c", open);
      await item!.run({} as never);
      expect(move.mutate).toHaveBeenCalledExactlyOnceWith(toTop(seen("thr_c")));
    },
  );
  it("reopens a completed conversation from the same menu", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const toggle = app.threadActions.find((action) => action.id === "toggle-done")!;
    const mutate = vi.fn();
    const action = toggle.item({
      thread,
      data: { members, rows: rowsOf([row("thr_b")]), setCompleted: { mutate } },
    } as never)!;
    expect(action.label).toBe(strings.threadBot.markNotDone);
    await action.run({} as never);
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      botId: "bot_a",
      thread: seen("thr_b", [], ["thr_b"]),
      completed: false,
    });
    expect(
      toggle.item({
        thread: { ...thread, id: "thr_project" },
        data: { members, rows: rowsOf([row("thr_b")]) },
      } as never),
    ).toBeNull();
  });
  it("says Not done for a sub-chat that is done with the conversation above it", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const toggle = app.threadActions.find((action) => action.id === "toggle-done")!;
    const mutate = vi.fn();
    const item = (id: string) =>
      toggle.item({
        thread: { id, archivedAt: null },
        data: {
          members: new Map([...members, ...membersOf("bot_g", ["thr_guest"])]),
          rows: rowsOf([
            row("thr_b"),
            row("thr_c", "thr_spawned"),
            row("thr_spawned", "thr_b"),
            row("thr_guest", "thr_b"),
            row("thr_a"),
          ]),
          setCompleted: { mutate },
        },
      } as never)!;
    expect(item("thr_c").label).toBe(strings.threadBot.markNotDone);
    await item("thr_c").run({} as never);
    expect(mutate).toHaveBeenCalledExactlyOnceWith({
      botId: "bot_a",
      thread: seen("thr_c", ["thr_spawned", "thr_b"], ["thr_b"]),
      completed: false,
    });
    expect(item("thr_guest").label).toBe(strings.threadBot.markDone);
    expect(item("thr_a").label).toBe(strings.threadBot.markDone);
  });
  it("says Done for a conversation brought back under an archived done one", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const toggle = app.threadActions.find((action) => action.id === "toggle-done")!;
    const rows = rowsOf([row("thr_b", null, { isArchived: true }), row("thr_c", "thr_b")]);
    const item = toggle.item({
      thread: { ...thread, id: "thr_c" },
      data: { members, rows, setCompleted: { mutate: vi.fn() } },
    } as never)!;
    expect(item.label).toBe(strings.threadBot.markDone);
  });
});

describe("the bot page's look", () => {
  const look: Look = { shape: "circle", expression: "proud", color: "#3b93f0", motion: "calm" };
  const pick = (tab: string, name: string) => {
    fireEvent.click(screen.getByRole("button", { name: tab }));
    fireEvent.click(screen.getByRole("button", { name }));
  };

  it("draws its tabs as compact toggles", async () => {
    await openPage(() => detailOf(null, look));
    const tab = screen.getByRole("button", { name: strings.look.tabs.shape });
    expect(tab.className.split(" ")).toContain("rounded-compact");
    expect(tab.className.split(" ")).not.toContain("rounded-md");
  });

  it("saves the shape, expression, colour and motion picked here", async () => {
    const { updates } = await openPage(() => detailOf(null, look));
    pick(strings.look.tabs.shape, strings.look.shapes.triangle);
    pick(strings.look.tabs.expression, strings.look.expressions.sleepy);
    pick(strings.look.tabs.motion, strings.look.motions.still);
    fireEvent.click(screen.getByRole("button", { name: strings.look.tabs.color }));
    expect(
      screen
        .getByRole("button", { name: strings.look.colors["#3b93f0"] })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.change(screen.getByLabelText(strings.look.customColor), {
      target: { value: "#123abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({
      look: { shape: "triangle", expression: "sleepy", color: "#123abc", motion: "still" },
    });
    expect(updates[0]).not.toHaveProperty("appearance");
  });

  it("starts from the nearest look for a bot saved before looks", async () => {
    const { updates } = await openPage(() => detailOf(null));
    fireEvent.click(screen.getByRole("button", { name: strings.save }));
    await waitFor(() => expect(updates).toHaveLength(1));
    expect(updates[0]).toMatchObject({ look: lookOf(appearance) });
  });
});

function StrictPanel({ subPath }: { subPath: string }) {
  return (
    <StrictMode>
      <BotsPanel subPath={subPath} />
    </StrictMode>
  );
}

describe("opening a bot draft", () => {
  it("opens the normal screen directly from the bot editor", async () => {
    const { view } = await openPage(() => detailOf(null));
    fireEvent.click(screen.getByRole("button", { name: strings.newConversation }));
    expect(view.inspection.navigateCalls).toEqual([
      { method: "toCompose", options: { focusPrompt: true } },
    ]);
    expect(view.inspection.composer.draft.mentions).toMatchObject([
      { id: "bot_1", pluginId: "1ma-bots" },
    ]);
    expect(view.inspection.composer.submits).toEqual([]);
  });
  it("seeds the new bot returned by Create", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const view = renderSlot(
      { ...panel, component: StrictPanel },
      { subPath: "new" },
      {
        pluginId: "1ma-bots",
        rpc: {
          "bots.v2.list": () => ({ bots: [], sections: [] }),
          "bots.v2.get": () => ({ ...detailOf(null), instructions: "" }),
          "bots.v1.events": () => ({ events: [] }),
          "bots.v2.create": () => ({ ...detailOf(null), instructions: "" }),
        },
      },
    );
    fireEvent.change(await screen.findByLabelText(strings.fields.name), {
      target: { value: "Marketer" },
    });
    fireEvent.click(screen.getByRole("button", { name: strings.create }));
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toEqual([
        {
          method: "toPluginPanel",
          path: "bots",
          options: { subPath: "bot_1/chat", replace: true },
        },
      ]),
    );
    view.rerender(<StrictPanel subPath="bot_1/chat" />);
    await waitFor(() =>
      expect(view.inspection.navigateCalls.at(-1)).toEqual({
        method: "toPluginPanel",
        path: "bots",
        options: { subPath: "bot_1", replace: true },
      }),
    );
    view.rerender(<StrictPanel subPath="bot_1" />);
    await waitFor(() => expect(view.inspection.navigateCalls.at(-1)?.method).toBe("toCompose"));
    expect(view.inspection.composer.draft.text).toContain(strings.firstPrompt("Marketer"));
  });
  it("abandons a chat route left before the bot detail arrives", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    let finish!: (bot: BotDetail) => void;
    const detail = new Promise<BotDetail>((resolve) => {
      finish = resolve;
    });
    const view = renderSlot(panel, { subPath: "bot_1/chat" } as never, {
      pluginId: "1ma-bots",
      rpc: { "bots.v2.get": () => detail },
    });
    await waitFor(() =>
      expect(view.inspection.rpcCalls.some((call) => call.method === "bots.v2.get")).toBe(true),
    );
    view.unmount();
    finish(detailOf(null));
    await detail;
    expect(view.inspection.navigateCalls).toEqual([]);
    expect(view.inspection.composer.draft.text).toBe("");
  });
  async function entry(
    detail: BotDetail,
    composer: NonNullable<RenderSlotOptions["composer"]> = {},
  ) {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const view = renderSlot(
      { ...panel, component: StrictPanel },
      { subPath: "bot_1/chat" },
      {
        pluginId: "1ma-bots",
        composer: { scope: { kind: "new-thread", projectId: null }, ...composer },
        rpc: {
          "bots.v2.get": () => detail,
          "bots.v2.list": () => ({ bots: [] }),
          "bots.v1.events": () => ({ events: [] }),
        },
      },
    );
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toEqual([
        { method: "toPluginPanel", path: "bots", options: { subPath: "bot_1", replace: true } },
      ]),
    );
    view.rerender(<StrictPanel subPath="bot_1" />);
    await waitFor(() => expect(view.inspection.navigateCalls.at(-1)?.method).toBe("toCompose"));
    return view;
  }
  it.each([
    ["", 0, undefined, strings.firstPrompt("Marketer")],
    ["", 0, "Custom starter", "Custom starter"],
    ["Prior instructions", 0, undefined, ""],
    ["", 2, undefined, ""],
  ] as const)(
    "seeds once and replaces the chat history entry (%s, %i, %s)",
    async (instructions, conversations, firstMessage, starter) => {
      const view = await entry({
        ...detailOf(null),
        instructions,
        conversations,
        start: {
          projectId: "proj_a",
          providerId: "coworker-provider",
          model: "coworker-model",
          reasoningLevel: "high",
          ...(firstMessage !== undefined && { firstMessage }),
        },
      });
      const log = view.inspection.composer;
      expect(log.draft.text.trim()).toBe(("@Marketer " + starter).trim());
      expect(log.draft.mentions).toMatchObject([
        { from: 0, to: 9, pluginId: "1ma-bots", provider: "coworkers", id: "bot_1" },
      ]);
      expect(view.inspection.navigateCalls.at(-1)).toEqual({
        method: "toCompose",
        options: { projectId: "proj_a", focusPrompt: true },
      });
      expect(log.submits).toEqual([]);
      expect(log.selections).toEqual([]);
      view.rerender(<StrictPanel subPath="bot_1" />);
      expect(view.inspection.navigateCalls).toHaveLength(2);
    },
  );
  it("keeps the seeded onboarding draft when instructions arrive", async () => {
    const detail = { ...detailOf(null), instructions: "", conversations: 0 };
    const view = await entry(detail);
    const before = view.inspection.composer.draft;
    detail.instructions = "Write posts.";
    detail.conversations = 1;
    await view.behavior.experimental_invalidateRpc(null);
    expect(view.inspection.composer.draft).toEqual(before);
    expect(view.inspection.navigateCalls).toHaveLength(2);
  });
  it("appends only the pill and keeps the existing attachment and mention", async () => {
    const file = { type: "localImage" as const, name: "draft.png", path: "/tmp/draft.png" };
    const existing = { kind: "thread" as const, threadId: "thr_x", from: 0, to: 6, label: "Brief" };
    const view = await entry(
      { ...detailOf(null), start: { firstMessage: "Unwanted starter" } },
      { text: "@Brief notes", mentions: [existing], attachments: [file] },
    );
    expect(view.inspection.composer.draft).toMatchObject({
      text: "@Brief notes @Marketer ",
      attachments: [file],
      mentions: [existing, { id: "bot_1", from: 13, to: 22 }],
    });
  });
  it.each(["bot_1", "bot_other"])("preserves the draft with bot %s", async (id) => {
    const mention = {
      kind: "plugin" as const,
      pluginId: "1ma-bots",
      provider: "coworkers",
      id,
      label: "Existing",
      icon: null,
      from: 0,
      to: 9,
    };
    vi.mocked(toast.error).mockClear();
    const view = await entry(detailOf(null), { text: "@Existing work", mentions: [mention] });
    expect(vi.mocked(toast.error).mock.calls.map(([message]) => message)).toEqual(
      id === "bot_1" ? [] : [strings.otherCoworker],
    );
    expect(view.inspection.composer.draft).toMatchObject({
      text: "@Existing work",
      mentions: [mention],
    });
  });
});

describe("a bot left in the New task field", () => {
  const picked = {
    kind: "plugin" as const,
    pluginId: "1ma-bots",
    provider: "coworkers",
    id: "bot_1",
    label: "Marketer",
    icon: null,
    from: 0,
    to: 9,
  };
  const startPage = { kind: "new-thread" as const, projectId: null };
  const task = {
    kind: "thread" as const,
    threadId: "thr_x",
    projectId: "proj_1",
    environmentId: null,
  };
  async function open(composer: NonNullable<RenderSlotOptions["composer"]>) {
    const app = await loadPluginApp(() => import("./app.js"));
    return renderSlot(app.appOverlays[0]!, {}, { pluginId: "1ma-bots", composer });
  }
  it("is gone when the app opens again", async () => {
    const view = await open({ scope: startPage, text: "@Marketer ", mentions: [picked] });
    expect(view.inspection.composer.draft).toMatchObject({ text: "", mentions: [] });
  });
  it("stays after the click and is gone once a task opens", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const Overlay = app.appOverlays[0]!.component;
    const App = ({ subPath }: { subPath: string }) => (
      <>
        <Overlay />
        <StrictPanel subPath={subPath} />
      </>
    );
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const view = renderSlot(
      { ...panel, component: App },
      { subPath: "bot_1/chat" },
      {
        pluginId: "1ma-bots",
        composer: { scope: startPage },
        rpc: {
          "bots.v2.get": () => detailOf(null),
          "bots.v2.list": () => ({ bots: [] }),
          "bots.v1.events": () => ({ events: [] }),
        },
      },
    );
    await waitFor(() => expect(view.inspection.navigateCalls).toHaveLength(1));
    view.rerender(<App subPath="bot_1" />);
    await waitFor(() => expect(view.inspection.navigateCalls.at(-1)?.method).toBe("toCompose"));
    expect(view.inspection.composer.draft.text).toBe("@Marketer ");
    await view.behavior.setComposerScope({ kind: "new-thread", projectId: "proj_1" });
    expect(view.inspection.composer.draft.text).toBe("@Marketer ");
    await view.behavior.setComposerScope(task);
    expect(view.inspection.composer.draft).toMatchObject({ text: "", mentions: [] });
  });
  it("stays when another window moves between tasks and opens Settings", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const Overlay = app.appOverlays[0]!.component;
    const App = () => {
      const field = useComposer();
      return (
        <>
          <Overlay />
          <button onClick={() => field.replace({ text: "@Marketer ", mentions: [picked] })}>
            Pick a bot
          </button>
        </>
      );
    };
    const view = renderSlot(
      { ...app.appOverlays[0]!, component: App },
      {},
      { pluginId: "1ma-bots", composer: { scope: startPage } },
    );
    await view.behavior.setComposerScope(task);
    // The windows of one server share the New task draft: the first one picks a bot now.
    fireEvent.click(screen.getByRole("button", { name: "Pick a bot" }));
    await view.behavior.setComposerScope({ ...task, threadId: "thr_y" });
    await view.behavior.setComposerScope(startPage);
    expect(view.inspection.composer.draft).toMatchObject({
      text: "@Marketer ",
      mentions: [picked],
    });
  });
  it.each([
    ["words", { text: "@Marketer write a post", mentions: [picked] }],
    [
      "a file",
      {
        text: "@Marketer ",
        mentions: [picked],
        attachments: [{ type: "localImage" as const, name: "a.png", path: "/tmp/a.png" }],
      },
    ],
    [
      "another mention",
      {
        text: "@Marketer @Brief ",
        mentions: [
          picked,
          { kind: "thread" as const, threadId: "thr_y", from: 10, to: 16, label: "Brief" },
        ],
      },
    ],
    [
      "no bot",
      {
        text: "@Brief ",
        mentions: [{ kind: "thread" as const, threadId: "thr_y", from: 0, to: 6, label: "Brief" }],
      },
    ],
  ])("keeps a draft with %s", async (_, draft) => {
    const view = await open({ scope: startPage, ...draft });
    expect(view.inspection.composer.draft).toMatchObject(draft);
    await view.behavior.setComposerScope(task);
    expect(view.inspection.composer.draft).toMatchObject(draft);
  });
  it("is gone from the first New task page when the app opens on a task", async () => {
    const view = await open({ scope: task, text: "@Marketer ", mentions: [picked] });
    await view.behavior.setComposerScope(startPage);
    expect(view.inspection.composer.draft).toMatchObject({ text: "", mentions: [] });
  });
  it("leaves a task's own draft alone", async () => {
    const view = await open({ scope: task, text: "@Marketer ", mentions: [picked] });
    expect(view.inspection.composer.draft.text).toBe("@Marketer ");
  });
});

describe("the routine confirmation card", () => {
  const payload = {
    prompt: "Turn on the routine «Weekly ads report»?",
    shortLabel: "Routine",
    options: [
      {
        value: "yes",
        label: "Turn on",
        description:
          "Marketer · every Monday at 09:00 (Europe/Warsaw) · Site · opus · auto. Task: Write the weekly ads report",
      },
      {
        value: "no",
        label: "Don't turn on",
        description: "The routine stays saved and off; you can turn it on later.",
      },
    ],
  };

  async function card(
    shown: unknown,
    submit = vi.fn(async (_value: unknown) => undefined),
    cancel = vi.fn(async () => undefined),
  ) {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    const app = await loadPluginApp(() => import("./app.js"));
    const slot = renderSlot(app.pendingInteractions[0]!, {
      interaction: {
        id: "pint_routine",
        threadId: "thr_chat",
        title: "Turn on the routine «Weekly ads report»?",
        payload: shown as never,
        createdAt: 0,
        expiresAt: null,
      },
      submit,
      cancel,
    });
    const button = (text: string) => slot.getByText(text).closest("button")!;
    return { slot, submit, cancel, button };
  }

  it("shows what will run and submits the owner's yes", async () => {
    const t = await card(payload);
    expect(t.slot.getAllByText("Turn on the routine «Weekly ads report»?").length).toBeGreaterThan(
      0,
    );
    expect(t.slot.getByText(payload.options[0]!.description)).toBeTruthy();
    fireEvent.click(t.button("Turn on"));
    fireEvent.click(t.button("Submit answer"));
    expect(t.submit).toHaveBeenCalledWith({ answers: { routine: { selected: ["yes"] } } });
  });

  it("cancels, and offers a cancel when the card cannot be read", async () => {
    const t = await card(payload);
    fireEvent.click(t.button("Cancel"));
    expect(t.cancel).toHaveBeenCalledTimes(1);
    cleanup();
    const broken = await card({ prompt: "?" });
    expect(broken.slot.getByText(strings.routineCard.unreadable)).toBeTruthy();
    fireEvent.click(broken.button(strings.routineCard.cancel));
    expect(broken.cancel).toHaveBeenCalledTimes(1);
  });
});

describe("routines", () => {
  const NEXT = Date.UTC(2026, 11, 14, 8);
  const routine = (id: string, name: string, extra: Partial<RoutineSummary> = {}) =>
    ({
      id,
      botId: "bot_1",
      name,
      enabled: true,
      pausedReason: null,
      proposed: false,
      schedule: "every Monday at 09:00 (Europe/Warsaw)",
      project: "site",
      nextRunAt: NEXT,
      now: null,
      onEvent: false,
      inSetup: false,
      lastEventAt: null,
      ...extra,
    }) satisfies RoutineSummary;
  const nextRun = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(NEXT));

  async function routinesTab(
    shown: RoutineSummary[],
    rpc: RenderSlotOptions["rpc"] = {},
    subPath = "routines",
  ) {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const view = renderSlot(panel, { subPath } as never, {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.list": () => ({ bots: [bot("bot_1", "Marketer"), bot("bot_2", "Editor")] }),
        "bots.v2.routines": () => ({ routines: shown, total: shown.length }),
        ...rpc,
      },
    });
    return view;
  }
  const rowOf = async (name: string) =>
    (await screen.findByText(name)).closest("[data-resource-row]") as HTMLElement;
  const calls = (view: Awaited<ReturnType<typeof routinesTab>>, method: string) =>
    view.inspection.rpcCalls.filter((call) => call.method === method).map((call) => call.input);

  it("are listed next to the bots with what each one is doing", async () => {
    await routinesTab([
      routine("rtn_on", "Weekly report"),
      routine("rtn_wait", "Inbox check", { now: "waiting" }),
      routine("rtn_queue", "Ads check", { now: "queued" }),
      routine("rtn_fail", "Site check", { pausedReason: "failures", nextRunAt: null }),
      routine("rtn_prop", "Digest", { enabled: false, proposed: true, nextRunAt: null }),
      routine("rtn_off", "Old", { enabled: false, nextRunAt: null, project: null }),
    ]);
    expect(screen.getByRole("tab", { name: /Routines/ }).getAttribute("aria-selected")).toBe(
      "true",
    );
    const text = async (name: string) => (await rowOf(name)).textContent;
    expect(await text("Weekly report")).toContain(nextRun);
    expect(await text("Weekly report")).toContain("Marketer");
    expect(await text("Weekly report")).toContain("site");
    expect(await text("Weekly report")).toContain("every Monday at 09:00");
    expect(await text("Inbox check")).toContain(strings.routines.state.waiting);
    expect(await text("Ads check")).toContain(strings.routines.state.queued);
    expect(await text("Site check")).toContain(strings.routines.state.failures);
    expect(await text("Digest")).toContain(strings.routines.state.proposed);
    expect(await text("Old")).toContain(strings.routines.state.off);
    expect(await text("Old")).toContain(strings.routines.noProject);
    const switchOf = async (name: string) =>
      within(await rowOf(name))
        .getByRole("switch")
        .getAttribute("aria-checked");
    expect(await switchOf("Weekly report")).toBe("true");
    expect(await switchOf("Site check")).toBe("false");
    expect(await switchOf("Digest")).toBe("false");
  });

  it("show only the bot the bot page linked to, asked for that bot alone", async () => {
    const view = await routinesTab(
      [routine("rtn_1", "Weekly report"), routine("rtn_2", "Edits", { botId: "bot_2" })],
      {},
      "routines/bot_2",
    );
    await screen.findByText("Edits");
    expect(screen.queryByText("Weekly report")).toBeNull();
    // The tab's count stays the whole list's.
    expect(calls(view, "bots.v2.routines")).toEqual(
      expect.arrayContaining([{ botId: "bot_2" }, {}]),
    );
  });

  it("change the bot page's filter to more bots, another bot alone, or every bot", async () => {
    const view = await routinesTab(
      [routine("rtn_1", "Weekly report"), routine("rtn_2", "Edits", { botId: "bot_2" })],
      {
        "bots.v2.routines": ofBot([
          routine("rtn_1", "Weekly report"),
          routine("rtn_2", "Edits", { botId: "bot_2" }),
        ]),
      },
      "routines/bot_2",
    );
    await screen.findByText("Edits");
    const pick = async (name: string) => {
      fireEvent.keyDown(await screen.findByRole("button", { name: /^Filters/ }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitemcheckbox", { name }));
      fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    };
    // From the bot page's filter: add another bot, keep that one alone, then clear.
    await pick("Marketer");
    await screen.findByText("Weekly report");
    expect(screen.getByText("Edits")).toBeTruthy();
    await pick("Editor");
    await waitFor(() => expect(calls(view, "bots.v2.routines")).toContainEqual({ botId: "bot_1" }));
    await waitFor(() => expect(screen.queryByText("Edits")).toBeNull());
    await screen.findByText("Weekly report");
    await pick("Marketer");
    await screen.findByText("Edits");
    expect(screen.getByText("Weekly report")).toBeTruthy();
  });

  async function infoSection(
    members: ReadonlyMap<string, BotMember>,
    shown: RoutineSummary[],
    rpc: RenderSlotOptions["rpc"] = {},
  ) {
    const app = await loadPluginApp(() => import("./app.js"));
    const section = app.threadInfoSections.find((item) => item.id === "bot-routines")!;
    // In bb's group with Child tasks (order 10), which goes first on a tie, before Forks (20).
    expect([section.group, section.order]).toEqual(["1_related", 10]);
    return renderSlot(
      section,
      { threadId: "thr_a", projectId: "proj_1", environment: null },
      {
        pluginId: "1ma-bots",
        rpc: {
          "bots.v2.forThreads": (input) => membersFor(members, input),
          "bots.v2.routines": ofBot(shown),
          "bots.v2.setRoutineEnabled": () => ({ ok: true }),
          ...rpc,
        },
      },
    );
  }

  it("show the task's bot's routines in its Info, with when each runs", async () => {
    const lastEvent = Date.UTC(2026, 11, 19, 16, 40);
    const view = await infoSection(membersOf("bot_1", ["thr_a"]), [
      routine("rtn_on", "Weekly report"),
      routine("rtn_lead", "New lead", { onEvent: true, nextRunAt: null, lastEventAt: lastEvent }),
      routine("rtn_off", "Competitor digest", { enabled: false, nextRunAt: null }),
      routine("rtn_other", "Edits", { botId: "bot_2" }),
    ]);
    const section = await screen.findByRole("region", { name: strings.routines.tab });
    expect(within(section).getByRole("heading").textContent).toBe(`${strings.routines.tab}3`);
    const line = (name: string) =>
      within(section).getByRole("button", { name }).nextElementSibling?.textContent;
    expect(line("Weekly report")).toBe(`every Monday at 09:00 (Europe/Warsaw) · next ${nextRun}`);
    expect(line("New lead")).toBe(
      `${strings.routines.onEvent} · ${strings.routines.lastEvent(
        new Intl.DateTimeFormat(undefined, {
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        }).format(new Date(lastEvent)),
      )}`,
    );
    expect(line("Competitor digest")).toBe(
      `every Monday at 09:00 (Europe/Warsaw) · ${strings.routines.state.off}`,
    );
    expect(within(section).queryByText("Edits")).toBeNull();
    expect(calls(view, "bots.v2.routines")).toEqual([{ botId: "bot_1" }]);
  });

  it.each([
    ["a task with no bot", new Map<string, BotMember>()],
    ["a bot with no routines", membersOf("bot_2", ["thr_a"])],
  ])("are not shown in the Info of %s", async (_name, members) => {
    const view = await infoSection(members, [routine("rtn_on", "Weekly report")]);
    await waitFor(() =>
      expect(view.inspection.rpcCalls.some((call) => call.method === "bots.v2.forThreads")).toBe(
        true,
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("region", { name: strings.routines.tab })).toBeNull();
    expect(screen.queryByText("Weekly report")).toBeNull();
  });

  it("turn on and off from a task's Info, and open the routine or the bot's list", async () => {
    const view = await infoSection(membersOf("bot_1", ["thr_a"]), [
      routine("rtn_on", "Weekly report"),
    ]);
    const toggle = await screen.findByRole("switch", {
      name: strings.routines.turnOff("Weekly report"),
    });
    // bb's row opens on a click anywhere through its name button's overlay;
    // a control is clickable only lifted above it (the e2e clicks it for real).
    expect(toggle.closest(".relative.z-10")).not.toBeNull();
    fireEvent.click(toggle);
    await waitFor(() =>
      expect(calls(view, "bots.v2.setRoutineEnabled")).toEqual([
        { routineId: "rtn_on", enabled: false },
      ]),
    );
    fireEvent.click(screen.getByRole("button", { name: "Weekly report" }));
    fireEvent.click(screen.getByRole("button", { name: strings.routines.showAll }));
    expect(view.inspection.navigateCalls).toEqual([
      { method: "toPluginPanel", path: "bots", options: { subPath: "routine/rtn_on" } },
      { method: "toPluginPanel", path: "bots", options: { subPath: "routines/bot_1" } },
    ]);
  });

  it("say what to set when the server refuses to turn one on", async () => {
    vi.mocked(toast.error).mockClear();
    const refusal =
      "The bot's New tasks have no permission mode. " + strings.routines.chooseSettings;
    const view = await routinesTab(
      [routine("rtn_off", "Old", { enabled: false, nextRunAt: null })],
      {
        "bots.v2.setRoutineEnabled": () => {
          throw new Error(refusal);
        },
      },
    );
    fireEvent.click(
      within(await rowOf("Old")).getByRole("switch", { name: strings.routines.turnOn("Old") }),
    );
    await waitFor(() => expect(vi.mocked(toast.error)).toHaveBeenCalled());
    expect(String(vi.mocked(toast.error).mock.calls[0]![0])).toContain(
      strings.routines.chooseSettings,
    );
    expect(calls(view, "bots.v2.setRoutineEnabled")).toEqual([
      { routineId: "rtn_off", enabled: true },
    ]);
  });

  it("turn a bot's proposal on by the same switch", async () => {
    let shown = [
      routine("rtn_prop", "Digest", { enabled: false, proposed: true, nextRunAt: null }),
    ];
    const view = await routinesTab([], {
      "bots.v2.routines": () => ({ routines: shown, total: shown.length }),
      "bots.v2.setRoutineEnabled": () => {
        shown = [routine("rtn_prop", "Digest")];
        return { ok: true };
      },
    });
    fireEvent.click(within(await rowOf("Digest")).getByRole("switch"));
    await waitFor(() =>
      expect(calls(view, "bots.v2.setRoutineEnabled")).toEqual([
        { routineId: "rtn_prop", enabled: true },
      ]),
    );
    await view.behavior.experimental_invalidateRpc(null);
    await waitFor(async () => expect((await rowOf("Digest")).textContent).toContain(nextRun));
    expect((await rowOf("Digest")).textContent).not.toContain(strings.routines.state.proposed);
  });

  it("run now, pause and delete from the row's menu", async () => {
    vi.mocked(toast.success).mockClear();
    let shown = [routine("rtn_1", "Weekly report")];
    const view = await routinesTab([], {
      "bots.v2.routines": () => ({ routines: shown, total: shown.length }),
      "bots.v2.runRoutine": () => ({ threadId: "thr_run" }),
      "bots.v2.setRoutineEnabled": () => ({ ok: true }),
      "bots.v2.removeRoutine": () => {
        shown = [];
        return { ok: true, left: [] };
      },
    });
    const menu = async (item: string) => {
      fireEvent.keyDown(
        await screen.findByRole("button", { name: strings.routines.actions("Weekly report") }),
        { key: "Enter" },
      );
      fireEvent.click(await screen.findByRole("menuitem", { name: item }));
    };
    await menu(strings.routines.runNow);
    await waitFor(() =>
      expect(calls(view, "bots.v2.runRoutine")).toEqual([{ routineId: "rtn_1" }]),
    );
    await waitFor(() =>
      expect(vi.mocked(toast.success)).toHaveBeenCalledWith(strings.routines.started),
    );
    await menu(strings.routines.pause);
    await waitFor(() =>
      expect(calls(view, "bots.v2.setRoutineEnabled")).toEqual([
        { routineId: "rtn_1", enabled: false },
      ]),
    );
    await menu(strings.routines.remove);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(strings.routines.removeConfirm("Weekly report"));
    fireEvent.click(within(dialog).getByRole("button", { name: strings.routines.remove }));
    await waitFor(() =>
      expect(calls(view, "bots.v2.removeRoutine")).toEqual([{ routineId: "rtn_1" }]),
    );
    await view.behavior.experimental_invalidateRpc(null);
    await screen.findByText(strings.routines.none);
  });

  it("warn when a deleted routine's GitHub webhook stayed", async () => {
    vi.mocked(toast.success).mockClear();
    vi.mocked(toast.warning).mockClear();
    let shown = [routine("rtn_1", "Weekly report")];
    const left = [{ repo: "acme/site", reason: "Not Found" }];
    await routinesTab([], {
      "bots.v2.routines": () => ({ routines: shown, total: shown.length }),
      "bots.v2.removeRoutine": () => {
        shown = [];
        return { ok: true, left };
      },
    });
    fireEvent.keyDown(
      await screen.findByRole("button", { name: strings.routines.actions("Weekly report") }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: strings.routines.remove }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: strings.routines.remove }));
    await waitFor(() =>
      expect(vi.mocked(toast.warning)).toHaveBeenCalledWith(
        strings.routines.events.githubLeft(left),
      ),
    );
    expect(vi.mocked(toast.success)).not.toHaveBeenCalled();
  });

  it("open a new task with the chosen bot, asking what to do and when", async () => {
    const view = await routinesTab([], { "bots.v2.launch": () => ({ threadId: "thr_new" }) });
    fireEvent.keyDown(
      await screen.findByRole("button", { name: `${strings.routines.newRoutine} options` }),
      { key: "Enter" },
    );
    fireEvent.click(await screen.findByRole("menuitem", { name: "Editor" }));
    await waitFor(() =>
      expect(view.inspection.navigateCalls).toContainEqual({
        method: "toThread",
        threadId: "thr_new",
      }),
    );
    expect(calls(view, "bots.v2.launch")).toEqual([
      { botId: "bot_2", message: strings.routines.askWhat },
    ]);
  });

  it("show one routine with what it does and its runs, each opening its task", async () => {
    const detail: RoutineDetail = {
      ...routine("rtn_1", "Weekly report"),
      message: "Write the weekly ads report",
      model: "gpt",
      timeLimitMinutes: 120,
      events: null,
      runs: [
        {
          id: "run_2",
          status: "succeeded",
          skipReason: null,
          error: null,
          threadId: "thr_run",
          at: NEXT - 60_000,
          startedAt: NEXT - 60_000,
          finishedAt: NEXT,
        },
        {
          id: "run_1",
          status: "skipped",
          skipReason: "missed",
          error: null,
          threadId: null,
          at: NEXT - 3_600_000,
          startedAt: null,
          finishedAt: NEXT - 3_600_000,
        },
      ],
    };
    const view = await routinesTab([], { "bots.v2.routine": () => detail }, "routine/rtn_1");
    await screen.findByRole("heading", { name: "Weekly report" });
    const page = document.body.textContent!;
    for (const part of [
      "Write the weekly ads report",
      "Marketer",
      "site",
      "gpt",
      strings.routines.minutes(120),
      "every Monday at 09:00 (Europe/Warsaw)",
      nextRun,
      "1 min",
      "missed",
    ])
      expect(page, part).toContain(part);
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
    fireEvent.click(
      screen.getByRole("img", { name: strings.routines.runStatus.succeeded }).closest("button")!,
    );
    expect(view.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_run" }]);
  });

  describe("on events", () => {
    const ev = strings.routines.events;
    const AT = NEXT - 120_000;
    const events = (extra: Partial<RoutineEvents> = {}): RoutineEvents => ({
      setupUntil: null,
      conditions: "status is new · phone exists",
      fields: ["lead.name", "lead.phone"],
      github: null,
      maxPerHour: 10,
      addressIssuedAt: AT,
      signature: "none",
      recent: [
        {
          id: "evt_2",
          at: AT,
          opened: true,
          batch: 3,
          run: {
            id: "run_1",
            status: "running",
            skipReason: null,
            error: null,
            threadId: "thr_run",
            at: AT,
            startedAt: AT,
            finishedAt: null,
          },
        },
        { id: "evt_1", at: AT - 60_000, opened: false, batch: 3, run: null },
      ],
      today: { filtered: 12, duplicate: 2, over: 0 },
      samples: [],
      samplesMax: 5,
      ...extra,
    });
    const page = (routineExtra: Partial<RoutineSummary>, shown: RoutineEvents): RoutineDetail => ({
      ...routine("rtn_1", "New leads", {
        onEvent: true,
        schedule: "when an event comes",
        nextRunAt: null,
        lastEventAt: AT,
        ...routineExtra,
      }),
      message: "Answer each new lead",
      model: null,
      timeLimitMinutes: 60,
      runs: [],
      events: shown,
    });
    const time = (at: number) =>
      new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }).format(new Date(at));

    it("say while setting up what they wait for and the samples they took, with no Run now", async () => {
      const until = Date.now() + 3_600_000;
      const detail = page(
        { inSetup: true, enabled: false, lastEventAt: null },
        events({
          setupUntil: until,
          conditions: "",
          fields: [],
          recent: [],
          samples: [
            { id: "smp_1", at: AT, contentType: "application/json", size: 1229, fields: 14 },
          ],
        }),
      );
      await routinesTab([], { "bots.v2.routine": () => detail }, "routine/rtn_1");
      await screen.findByRole("heading", { name: "New leads" });
      const text = document.body.textContent!;
      for (const part of [
        strings.routines.onEvent,
        strings.routines.settingUp,
        ev.setup(1, 5, time(until)),
        ev.sample("application/json", "1.2 KB", 14),
        ev.signatureOf.none,
      ])
        expect(text, part).toContain(part);
      expect(text).not.toContain(ev.conditions);
      expect(screen.queryByRole("button", { name: strings.routines.runNow })).toBeNull();
      fireEvent.keyDown(
        screen.getByRole("button", { name: strings.routines.actions("New leads") }),
        {
          key: "Enter",
        },
      );
      await screen.findByRole("menuitem", { name: strings.routines.pause });
      expect(screen.queryByRole("menuitem", { name: strings.routines.runNow })).toBeNull();
    });

    it("show when they run and what came, each started run opening its task", async () => {
      const unstarted = (id: string, status: "queued" | "failed", batch: number) => ({
        id,
        at: AT - 3_600_000,
        opened: true,
        batch,
        run: {
          id: `run_${id}`,
          status,
          skipReason: null,
          error: null,
          threadId: null,
          at: AT - 3_600_000,
          startedAt: null,
          finishedAt: null,
        },
      });
      const shown = events();
      shown.recent.push(unstarted("evt_q", "queued", 2), unstarted("evt_f", "failed", 4));
      shown.conditions = "status is new · phone exists · source is one of ads, site, referral";
      const view = await routinesTab(
        [],
        { "bots.v2.routine": () => page({}, shown) },
        "routine/rtn_1",
      );
      await screen.findByRole("heading", { name: "New leads" });
      const text = document.body.textContent!;
      for (const part of [
        strings.routines.lastEvent(time(AT)),
        "status is new · phone exists",
        "lead.name, lead.phone",
        ev.perHour(10),
        ev.issued(time(AT)),
        ev.opened(3),
        ev.joined,
        ev.batch(strings.routines.runStatus.queued, 2),
        ev.batch(strings.routines.runStatus.failed, 4),
        ev.counts(12, 2, 0),
      ])
        expect(text, part).toContain(part);
      expect(screen.getAllByText(ev.opened(3))).toHaveLength(1);
      for (const value of document.querySelectorAll("[data-event-conditions], [data-event-fields]"))
        expect(value.className).not.toContain("truncate");
      fireEvent.click(screen.getByText(ev.opened(3)).closest("button")!);
      expect(view.inspection.navigateCalls).toEqual([{ method: "toThread", threadId: "thr_run" }]);
    });

    it("show the GitHub connection, renew it there and warn about a webhook that stayed", async () => {
      vi.mocked(toast.warning).mockClear();
      const left = [{ repo: "acme/old", reason: "Not Found" }];
      const view = await routinesTab(
        [],
        {
          "bots.v2.routine": () =>
            page(
              {},
              events({
                signature: "github",
                github: { repo: "acme/site", events: ["issues", "push"] },
              }),
            ),
          "bots.v2.newRoutineAddress": () => ({ address: null, key: null, left }),
        },
        "routine/rtn_1",
      );
      const row = await waitFor(() => {
        const found = document.querySelector("[data-event-github]");
        expect(found).not.toBeNull();
        return found!;
      });
      expect(row.textContent).toBe(ev.github("acme/site", ["issues", "push"]));
      expect(screen.queryByRole("button", { name: ev.addKey })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: ev.newAddress }));
      const confirm = await screen.findByRole("dialog");
      expect(confirm.textContent).toContain(ev.newAddressConfirmGitHub);
      fireEvent.click(within(confirm).getByRole("button", { name: ev.newAddress }));
      await waitFor(() =>
        expect(vi.mocked(toast.warning)).toHaveBeenCalledWith(ev.githubLeft(left)),
      );
      expect(calls(view, "bots.v2.newRoutineAddress")).toEqual([{ routineId: "rtn_1" }]);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(document.body.textContent).not.toContain(ev.shownOnce);
    });

    it("give a new address once after the owner confirms, and take the sender's key", async () => {
      const view = await routinesTab(
        [],
        {
          "bots.v2.routine": () => page({}, events()),
          "bots.v2.newRoutineAddress": () => ({
            address: "https://hooks.1ma.ai/h/rtn_1/abc",
            key: "whsec_made",
            left: [],
          }),
          "bots.v2.setRoutineSenderKey": () => ({ ok: true }),
        },
        "routine/rtn_1",
      );
      fireEvent.click(await screen.findByRole("button", { name: ev.newAddress }));
      const confirm = await screen.findByRole("dialog");
      expect(confirm.textContent).toContain(ev.newAddressConfirm);
      expect(calls(view, "bots.v2.newRoutineAddress")).toEqual([]);
      fireEvent.click(within(confirm).getByRole("button", { name: ev.newAddress }));
      await screen.findByText("https://hooks.1ma.ai/h/rtn_1/abc");
      expect(calls(view, "bots.v2.newRoutineAddress")).toEqual([{ routineId: "rtn_1" }]);
      expect(document.body.textContent).toContain(ev.shownOnce);
      expect(screen.getByText("whsec_made")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: ev.addKey }));
      const dialog = await screen.findByRole("dialog");
      const input = within(dialog).getByLabelText(ev.keyLabel);
      expect(input.getAttribute("type")).toBe("password");
      fireEvent.change(input, { target: { value: "whsec_abc" } });
      fireEvent.click(within(dialog).getByRole("button", { name: ev.keySave }));
      await waitFor(() =>
        expect(calls(view, "bots.v2.setRoutineSenderKey")).toEqual([
          { routineId: "rtn_1", key: "whsec_abc" },
        ]),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(screen.queryByText("whsec_made")).toBeNull();
      expect(screen.queryByText(ev.signingKey)).toBeNull();
      expect(screen.getByText("https://hooks.1ma.ai/h/rtn_1/abc")).toBeTruthy();
    });
  });

  it("are counted on the bot's page with the way to them", async () => {
    const app = await loadPluginApp(() => import("./app.js"));
    const panel = app.navPanels.find((item) => item.id === "bots")!;
    const view = renderSlot(panel, { subPath: "bot_1" } as never, {
      pluginId: "1ma-bots",
      rpc: {
        "bots.v2.get": () => ({
          ...bot("bot_1", "Marketer"),
          reach: null,
          conversations: 0,
          instructions: "",
          memory: "",
          memorySha256: "",
          defaults: null,
          newChat: {},
          start: {},
          revision: 1,
        }),
        "bots.v2.list": () => ({ bots: [] }),
        "bots.v1.events": () => ({ events: [] }),
        "bots.v2.routines": ofBot([
          routine("rtn_1", "A"),
          routine("rtn_2", "B"),
          routine("rtn_3", "C", { botId: "bot_2" }),
        ]),
      },
    });
    await screen.findByText(strings.routines.ofCoworker(2));
    fireEvent.click(screen.getByRole("button", { name: strings.routines.showAll }));
    expect(view.inspection.navigateCalls).toEqual([
      { method: "toPluginPanel", path: "bots", options: { subPath: "routines/bot_1" } },
    ]);
  });
});
