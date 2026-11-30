// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TooltipProvider } from "@/components/ui/tooltip";
import { makeSidebarThread } from "../app/model/fixtures.js";
import { SidebarRenameProvider } from "../app/rows/SidebarInlineRename.js";
import { ThreadRowNavigationProvider } from "../app/rows/threadRowNavigation.js";
import { WORKFLOW_ORIGINS_TAG } from "./workflow-runs.js";

installTestPluginRuntime();
const { ProjectThreadTree } = await import("../app/list/ProjectRow.js");

function Slot({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      <ThreadRowNavigationProvider>
        <SidebarRenameProvider>{children}</SidebarRenameProvider>
      </ThreadRowNavigationProvider>
    </TooltipProvider>
  );
}

const agent = (id: string, status: string, childThreadId: string | null = `thr_${id}`) => ({
  id,
  index: 0,
  label: `agent ${id}`,
  phase: null,
  status,
  childThreadId,
});
const run = (id: string, name: string, status: string, calls: ReturnType<typeof agent>[]) => ({
  id,
  name,
  description: "",
  status,
  currentPhase: null,
  phases: [{ title: "Review", detail: null, calls }],
  unphasedCalls: [],
  resultAvailable: false,
  error: null,
  createdAt: 0,
  startedAt: 0,
  finishedAt: null,
});

const working = makeSidebarThread({ id: "thr_working", title: "Working" });
// The provider's own workflows: bb counts them, the Workflows plugin has no
// run for this thread.
const busy = makeSidebarThread({ id: "thr_busy", title: "Busy", activity: { workflows: 2 } });
const quiet = makeSidebarThread({ id: "thr_quiet", title: "Quiet" });
const threads = [working, busy, quiet];

const selected = vi.fn();

function Tree() {
  return (
    <ProjectThreadTree
      onProjectSelect={selected}
      threadListState={{ status: "ready", threads }}
      compareThreads={(a, b) => b.id.localeCompare(a.id)}
      collapsedThreadIds={new Set()}
      collapsedEnvironmentIds={new Set()}
      onToggleThreadCollapsed={vi.fn()}
      onToggleEnvironmentCollapsed={vi.fn()}
    />
  );
}

function show(runs: (input: { threadId: string }) => unknown) {
  const asked: string[] = [];
  const origins = { threadIds: ["thr_working", "thr_gone"] };
  const view = renderSlot(
    { component: Slot },
    { children: <Tree /> },
    {
      rpc: {
        "1ma.workflowOrigins": () => origins,
        workflowActiveRuns: (input: unknown) => {
          asked.push((input as { threadId: string }).threadId);
          return runs(input as { threadId: string });
        },
      },
    },
  );
  const finish = () => {
    origins.threadIds = ["thr_gone"];
    return view.behavior.experimental_invalidateRpc([WORKFLOW_ORIGINS_TAG]);
  };
  return { ...view, asked, finish };
}

afterEach(() => {
  cleanup();
  selected.mockClear();
});

const rowOf = (id: string) => document.querySelector(`[data-sidebar-thread-id="${id}"]`)!;
const after = (a: Node, b: Node) =>
  Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

it("shows the runs going on in a thread right under it, and opens their agents", async () => {
  const view = show(() => ({
    runs: [
      {
        ...run("wfr_1", "review-changes", "running", [
          agent("a", "running"),
          agent("b", "running"),
          agent("c", "succeeded"),
          agent("d", "queued", null),
        ]),
        unphasedCalls: [agent("u", "running")],
      },
      run("wfr_2", "nightly", "queued", []),
      run("wfr_3", "finished", "succeeded", [agent("e", "succeeded")]),
    ],
  }));
  const review = await screen.findByRole("button", { name: "review-changes, 3 running" });
  expect(screen.getByRole("button", { name: "nightly, queued" })).not.toBeNull();
  expect(screen.queryByText("finished")).toBeNull();
  expect(view.asked).toEqual(["thr_working"]);
  expect(after(rowOf("thr_working"), review)).toBe(true);
  expect(after(review, rowOf("thr_quiet"))).toBe(true);

  const agentRow = (name: string) => screen.queryByRole("button", { name });
  expect(agentRow("agent a")).toBeNull();
  fireEvent.click(review);
  expect(review.getAttribute("aria-expanded")).toBe("true");
  for (const shown of ["agent a", "agent b", "agent u"]) expect(agentRow(shown)).not.toBeNull();
  expect(agentRow("agent c")).toBeNull();
  expect(agentRow("agent d")).toBeNull();

  fireEvent.click(agentRow("agent a")!);
  fireEvent.click(agentRow("agent b")!, { metaKey: true });
  expect(view.inspection.navigateCalls).toEqual([
    { method: "toThread", threadId: "thr_a", options: { split: false } },
    { method: "toThread", threadId: "thr_b", options: { split: true } },
  ]);
  // The plain click chose a thread, as a thread row does; opening beside does not.
  expect(selected).toHaveBeenCalledTimes(1);
});

it("follows a run as it goes on and drops it once the thread has none", async () => {
  let agents = [agent("a", "running")];
  const view = show(() => ({ runs: [run("wfr_1", "review-changes", "running", agents)] }));
  await screen.findByRole("button", { name: "review-changes, 1 running" });

  agents = [agent("a", "succeeded"), agent("b", "running"), agent("c", "running")];
  await view.behavior.experimental_invalidateRpc(["runs:thr_working"], "workflows");
  await screen.findByRole("button", { name: "review-changes, 2 running" });

  await view.finish();
  await waitFor(() => expect(screen.queryByText("review-changes")).toBeNull());
});

it("draws nothing when the Workflows plugin does not answer", async () => {
  const view = show(() => {
    throw new Error("Plugin workflows is not enabled");
  });
  await waitFor(() => expect(view.asked).toEqual(["thr_working"]));
  expect(rowOf("thr_working")).not.toBeNull();
  expect(screen.queryAllByRole("button", { name: /running|queued/ })).toEqual([]);
});
