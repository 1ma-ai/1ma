import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { WORKFLOWS_PLUGIN_ID, sidebarRpc } from "./workflow-runs.js";

// Whether bb's Workflows plugin is on, so the sidebar asks it for runs only
// then. Turning it on or off is seen on the sidebar's next read.
export function registerWorkflowsEnabled(bb: BbPluginApi) {
  bb.rpc.register(sidebarRpc, {
    "1ma.workflowsEnabled": async () => {
      const { plugins } = await bb.sdk.plugins.list();
      return {
        enabled: plugins.some((plugin) => plugin.id === WORKFLOWS_PLUGIN_ID && plugin.enabled),
      };
    },
  });
}
