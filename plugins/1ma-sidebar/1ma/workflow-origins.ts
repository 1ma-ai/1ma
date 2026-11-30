import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { WORKFLOW_ORIGINS_TAG, WORKFLOWS_PLUGIN_ID, sidebarRpc } from "./workflow-runs.js";

const PAGE = 100;
const AGENT_CHANGES = [
  "thread.created",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
] as const;

// The Workflows plugin runs each agent of a run in a hidden thread owned by
// the thread that started the run, and archives it once it is done, as Bots
// Sidebar reads them. Such a thread's origin has a run going on.
export function registerWorkflowOrigins(bb: BbPluginApi) {
  bb.rpc.register(sidebarRpc, {
    "1ma.workflowOrigins": async () => {
      const origins = new Set<string>();
      for (let offset = 0; ; offset += PAGE) {
        const page = await bb.sdk.threads.list({
          archived: false,
          includeHidden: true,
          originPluginId: WORKFLOWS_PLUGIN_ID,
          offset,
          limit: PAGE,
        });
        for (const { lifecycleOwnerThreadId } of page)
          if (lifecycleOwnerThreadId !== null) origins.add(lifecycleOwnerThreadId);
        if (page.length < PAGE) break;
      }
      return { threadIds: [...origins] };
    },
  });
  for (const change of AGENT_CHANGES)
    bb.events.on(change, ({ thread }) => {
      if (thread.originPluginId === WORKFLOWS_PLUGIN_ID)
        bb.rpc.experimental_invalidate([WORKFLOW_ORIGINS_TAG]);
    });
}
