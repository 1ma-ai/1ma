// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { installTestPluginRuntime, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { TooltipProvider } from "@/components/ui/tooltip";
import { makeSidebarThread } from "../app/model/fixtures.js";
import { SidebarRenameProvider } from "../app/rows/SidebarInlineRename.js";
import { ThreadRowNavigationProvider } from "../app/rows/threadRowNavigation.js";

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
const quiet = makeSidebarThread({ id: "thr_quiet", title: "Quiet" });
const threads = [working, quiet];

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

// Runs answer for thr_working only, as Workflows does for a thread.
function show(runs: () => unknown, enabled = true) {
  const asked: string[] = [];
  const view = renderSlot(
    { component: Slot },
    { children: <Tree /> },
    {
      rpc: {
        "1ma.workflowsEnabled": () => ({ enabled }),
        workflowActiveRuns: (input: unknown) => {
          const { threadId } = input as { threadId: string };
          asked.push(threadId);
          return threadId === "thr_working" ? runs() : { runs: [] };
        },
      },
    },
  );
  const changed = () => view.behavior.experimental_invalidateRpc(["runs:thr_working"], "workflows");
  return { ...view, asked, changed };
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
  expect(view.asked.sort()).toEqual(["thr_quiet", "thr_working"]);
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
  let status = "running";
  const view = show(() => ({ runs: [run("wfr_1", "review-changes", status, agents)] }));
  await screen.findByRole("button", { name: "review-changes, 1 running" });

  agents = [agent("a", "succeeded"), agent("b", "running"), agent("c", "running")];
  await view.changed();
  await screen.findByRole("button", { name: "review-changes, 2 running" });

  agents = [agent("a", "succeeded"), agent("b", "succeeded"), agent("c", "succeeded")];
  status = "succeeded";
  await view.changed();
  await waitFor(() => expect(screen.queryByText("review-changes")).toBeNull());
});

it("shows a run waiting for a slot or for its first agent", async () => {
  let current = run("wfr_1", "pre-agent", "queued", []);
  const view = show(() => ({ runs: [current] }));
  await screen.findByRole("button", { name: "pre-agent, queued" });

  current = run("wfr_1", "pre-agent", "running", []);
  await view.changed();
  await screen.findByRole("button", { name: "pre-agent, starting" });

  current = run("wfr_1", "pre-agent", "running", [agent("a", "running")]);
  await view.changed();
  await screen.findByRole("button", { name: "pre-agent, 1 running" });
});

it("asks nothing while the Workflows plugin is off", async () => {
  const view = show(() => ({ runs: [run("wfr_1", "nightly", "queued", [])] }), false);
  await waitFor(() => expect(rowOf("thr_working")).not.toBeNull());
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(view.asked).toEqual([]);
  expect(screen.queryByText("nightly")).toBeNull();
});

it("draws nothing when the Workflows plugin does not answer", async () => {
  const view = show(() => {
    throw new Error("Plugin workflows is not enabled");
  });
  await waitFor(() => expect(view.asked).toContain("thr_working"));
  expect(rowOf("thr_working")).not.toBeNull();
  expect(screen.queryAllByRole("button", { name: /running|queued/ })).toEqual([]);
});
