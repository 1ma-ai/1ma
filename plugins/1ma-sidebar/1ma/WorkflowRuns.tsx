import { useState } from "react";
import {
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { COARSE_POINTER_ROW_HEIGHT_CLASS } from "@/components/ui/coarse-pointer-sizing";
import { Icon } from "@/components/ui/icon";
import { LIST_HOVER_TRANSITION } from "@/components/ui/motion";
import {
  SIDEBAR_GROUP_TEXT_CLASS,
  SIDEBAR_ROW_BASE_CLASS,
  SIDEBAR_ROW_GLYPH_SLOT_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  SIDEBAR_STATUS_GLYPH_BOX_CLASS,
  getSidebarThreadGroupLineLeft,
  getSidebarTreeRowStyle,
} from "@/components/ui/sidebar-row-classes";
import { cn } from "@/lib/utils";
import type { SidebarThread } from "../app/model/sidebar-thread.js";
import { SidebarTreeBranch, getSidebarTreeBranchKind } from "../app/rows/SidebarTreeBranch.js";
import { strings } from "./strings.js";
import {
  WORKFLOWS_PLUGIN_ID,
  liveRuns,
  runningAgents,
  sidebarRpc,
  workflowsRpc,
  type WorkflowRun,
} from "./workflow-runs.js";

const ROW_CLASS = cn(
  "relative",
  SIDEBAR_ROW_BASE_CLASS,
  SIDEBAR_ROW_INTERACTIVE_STATE_CLASS,
  COARSE_POINTER_ROW_HEIGHT_CLASS,
  LIST_HOVER_TRANSITION,
  "text-left outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring",
);

// The workflow runs going on in a thread, as rows right under it, like Bots
// Sidebar draws them. bb itself shows them only inside the thread. Each
// mounted thread row asks Workflows itself: a run waiting for a slot or for
// its first agent has no other trace. Without the plugin nothing is asked.
// The runs are the thread's first children and hang from its line like
// them, and a run's agents hang from the run's line; `last` says no children
// of the thread follow the runs. Runs drawn after the thread row rather than
// among its children carry its parent's line past them when the thread has
// siblings below (`line`): `gapAbove` is the space between the thread row
// and the runs (1px among siblings, 2px inside the thread's own group).
export function WorkflowRuns({
  thread,
  depth,
  last,
  line,
  onProjectSelect,
}: {
  thread: SidebarThread;
  depth: number;
  last: boolean;
  line?: { parentRowDepth: number; gapAbove: "px" | "0.5" };
  onProjectSelect?: () => void;
}) {
  const workflows = useRpcQuery({
    contract: sidebarRpc,
    method: "1ma.workflowsEnabled",
    input: {},
  });
  const enabled = workflows.data?.enabled ?? false;
  const runs = useRpcQuery({
    contract: workflowsRpc,
    pluginId: WORKFLOWS_PLUGIN_ID,
    method: "workflowActiveRuns",
    input: { threadId: thread.id },
    enabled,
  });
  if (!enabled || !runs.data) return null;
  const live = liveRuns(runs.data.runs);
  if (live.length === 0) return null;
  return (
    <div className="relative space-y-px" data-workflow-runs="">
      {line ? <TreeLine parentRowDepth={line.parentRowDepth} gapAbove={line.gapAbove} /> : null}
      {live.map((run, index) => (
        <WorkflowRunRow
          key={run.id}
          run={run}
          depth={depth}
          branch={last ? getSidebarTreeBranchKind(index, live.length) : "through"}
          onProjectSelect={onProjectSelect}
        />
      ))}
    </div>
  );
}

// A parent's line carried past rows in a container whose top is `gapAbove`
// below the row before it. m-0 keeps the container's row spacing off it, so
// it reaches the container's last pixel.
function TreeLine({
  parentRowDepth,
  gapAbove,
}: {
  parentRowDepth: number;
  gapAbove: "px" | "0.5";
}) {
  return (
    <span
      aria-hidden="true"
      data-sidebar-tree-line=""
      className={cn(
        "pointer-events-none absolute bottom-0 m-0 w-px bg-border-hairline opacity-70",
        gapAbove === "px" ? "-top-px" : "-top-0.5",
      )}
      style={{ left: getSidebarThreadGroupLineLeft(parentRowDepth) }}
    />
  );
}

function WorkflowRunRow({
  run,
  depth,
  branch,
  onProjectSelect,
}: {
  run: WorkflowRun;
  depth: number;
  branch: "through" | "last";
  onProjectSelect?: () => void;
}) {
  const navigate = useBbNavigate();
  const [open, setOpen] = useState(false);
  const agents = runningAgents(run);
  const summary =
    run.status === "queued"
      ? strings.workflowQueued
      : agents.length === 0
        ? strings.workflowStarting
        : strings.workflowRunning(agents.length);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        aria-label={`${run.name}, ${summary}`}
        className={ROW_CLASS}
        style={getSidebarTreeRowStyle(depth)}
        onClick={() => setOpen(!open)}
      >
        <SidebarTreeBranch kind={branch} />
        <span className={cn(SIDEBAR_ROW_GLYPH_SLOT_CLASS, SIDEBAR_STATUS_GLYPH_BOX_CLASS)}>
          <ThreadStatusGlyph indicator="workflow" />
        </span>
        <span className="min-w-0 flex-1 truncate">{run.name}</span>
        <span className={cn("shrink-0 text-xs", SIDEBAR_GROUP_TEXT_CLASS)}>{summary}</span>
        <Icon
          name="ChevronRight"
          aria-hidden="true"
          className={cn(
            "mr-2 size-3 shrink-0 transition-transform duration-150",
            open && "rotate-90",
          )}
        />
      </button>
      {open && agents.length > 0 ? (
        <div className="relative space-y-px">
          {branch === "through" ? <TreeLine parentRowDepth={depth - 1} gapAbove="px" /> : null}
          {agents.map((agent, index) => (
            <button
              key={agent.id}
              type="button"
              aria-label={agent.label || strings.workflowAgent}
              className={ROW_CLASS}
              style={getSidebarTreeRowStyle(depth + 1)}
              onClick={(event) => {
                // Like a thread row: a plain click also tells the list a
                // thread was chosen (a temporary list closes then).
                const split = event.metaKey || event.ctrlKey;
                navigate.toThread(agent.childThreadId, { split });
                if (!split) onProjectSelect?.();
              }}
            >
              <SidebarTreeBranch kind={getSidebarTreeBranchKind(index, agents.length)} />
              <span className={cn(SIDEBAR_ROW_GLYPH_SLOT_CLASS, SIDEBAR_STATUS_GLYPH_BOX_CLASS)}>
                <ThreadStatusGlyph indicator="runtime" />
              </span>
              <span className="min-w-0 flex-1 truncate pr-2">
                {agent.label || strings.workflowAgent}
              </span>
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}
