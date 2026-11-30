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
  getSidebarThreadRowPaddingLeft,
} from "@/components/ui/sidebar-row-classes";
import { cn } from "@/lib/utils";
import type { SidebarThread } from "../app/model/sidebar-thread.js";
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
export function WorkflowRuns({
  thread,
  depth,
  onProjectSelect,
}: {
  thread: SidebarThread;
  depth: number;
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
  return liveRuns(runs.data.runs).map((run) => (
    <WorkflowRunRow key={run.id} run={run} depth={depth} onProjectSelect={onProjectSelect} />
  ));
}

function WorkflowRunRow({
  run,
  depth,
  onProjectSelect,
}: {
  run: WorkflowRun;
  depth: number;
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
        style={{ paddingLeft: getSidebarThreadRowPaddingLeft(depth) }}
        onClick={() => setOpen(!open)}
      >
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
      {open
        ? agents.map((agent) => (
            <button
              key={agent.id}
              type="button"
              aria-label={agent.label || strings.workflowAgent}
              className={ROW_CLASS}
              style={{ paddingLeft: getSidebarThreadRowPaddingLeft(depth + 1) }}
              onClick={(event) => {
                // Like a thread row: a plain click also tells the list a
                // thread was chosen (a temporary list closes then).
                const split = event.metaKey || event.ctrlKey;
                navigate.toThread(agent.childThreadId, { split });
                if (!split) onProjectSelect?.();
              }}
            >
              <span className={cn(SIDEBAR_ROW_GLYPH_SLOT_CLASS, SIDEBAR_STATUS_GLYPH_BOX_CLASS)}>
                <ThreadStatusGlyph indicator="runtime" />
              </span>
              <span className="min-w-0 flex-1 truncate pr-2">
                {agent.label || strings.workflowAgent}
              </span>
            </button>
          ))
        : null}
    </>
  );
}
