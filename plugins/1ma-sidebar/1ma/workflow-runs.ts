import type { PluginRpcMethodContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

// bb's built-in Workflows plugin. Its app shows a thread's runs inside the
// thread; the sidebar reads the same method to show them under the thread.
export const WORKFLOWS_PLUGIN_ID = "workflows";

// Only the fields the sidebar draws. Statuses stay strings: a status a newer
// bb adds must not make the whole answer unreadable.
const callSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.string(),
  childThreadId: z.string().nullable(),
});
const runSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.string(),
  phases: z.array(z.object({ calls: z.array(callSchema) })),
  unphasedCalls: z.array(callSchema),
});

export type WorkflowRun = z.infer<typeof runSchema>;
export type WorkflowCall = z.infer<typeof callSchema>;

export const workflowsRpc = {
  workflowActiveRuns: {
    tags: ({ threadId }: { threadId: string }) => [`runs:${threadId}`],
    input: z.object({ threadId: z.string() }),
    output: z.object({ runs: z.array(runSchema) }),
  },
} as const satisfies Record<string, PluginRpcMethodContract>;

// The threads with a run going on. The Workflows plugin marks none of them:
// a thread's activity.workflows counts the provider's own workflows only.
// The sidebar's server finds them by the hidden threads the runs' agents
// work in (see workflow-origins.ts).
export const WORKFLOW_ORIGINS_TAG = "workflow-origins";

export const sidebarRpc = {
  "1ma.workflowOrigins": {
    tags: () => [WORKFLOW_ORIGINS_TAG],
    input: z.object({}),
    output: z.object({ threadIds: z.array(z.string()) }),
  },
} as const satisfies Record<string, PluginRpcMethodContract>;

const LIVE = new Set(["queued", "running"]);

export const liveRuns = (runs: readonly WorkflowRun[]) =>
  runs.filter(({ status }) => LIVE.has(status));

// The agents a run has at work now, each with a thread to open.
export function runningAgents(run: WorkflowRun): (WorkflowCall & { childThreadId: string })[] {
  return [...run.phases.flatMap(({ calls }) => calls), ...run.unphasedCalls].filter(
    (agent): agent is WorkflowCall & { childThreadId: string } =>
      agent.status === "running" && agent.childThreadId !== null,
  );
}
