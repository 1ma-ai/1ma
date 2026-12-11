import type { BbPluginApi, PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { strings } from "../../strings.js";
import type { BotCall } from "../bot.js";
import type { Actor } from "./contract.js";
import type { Releases } from "./releases.js";

export const STATUS_TOOL = "sa_release_status";
export const COMMAND_TOOLS = {
  sa_release_stop: "stop",
  sa_release_continue: "continue",
  sa_release_retry: "retry",
} as const;
export const RELEASE_AGENT_TOOLS = [
  STATUS_TOOL,
  ...(Object.keys(COMMAND_TOOLS) as (keyof typeof COMMAND_TOOLS)[]),
];

export type AgentActor = Exclude<Actor, { kind: "panel" }>;

export interface ReleaseAgentDeps {
  readonly control: () => boolean;
  // Who calls, or null when the task may not use these tools.
  readonly actor: (call: BotCall) => Promise<AgentActor | null>;
  readonly releases: Pick<Releases, "act" | "agentStatus">;
}

function refuse(text: string): PluginAgentToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export async function releaseStatus(deps: ReleaseAgentDeps, call: BotCall) {
  const actor = await deps.actor(call);
  if (actor === null) return refuse(strings.notCoworker);
  const status = deps.releases.agentStatus(actor.repo);
  return status === null ? refuse(strings.coworkerNoTarget(actor.repo)) : JSON.stringify(status);
}

export async function releaseCommand(
  deps: ReleaseAgentDeps,
  call: BotCall,
  action: "stop" | "continue" | "retry",
) {
  const actor = await deps.actor(call);
  if (actor === null) return refuse(strings.notCoworker);
  const status = deps.releases.agentStatus(actor.repo);
  if (status === null) return refuse(strings.coworkerNoTarget(actor.repo));
  if (!deps.control()) return refuse(strings.superagentInactive);
  const result = await deps.releases.act({ action, targetId: status.id }, actor);
  const text = result.reply ?? deps.releases.agentStatus(actor.repo)?.waiting ?? "";
  return result.ok ? text || "done" : refuse(strings.releaseRefused(result.refusal ?? "", text));
}

export function registerReleaseAgentTools(bb: BbPluginApi, deps: ReleaseAgentDeps): void {
  bb.agents.registerTool({
    name: STATUS_TOOL,
    description: strings.releaseStatusDescription,
    presentation: {
      label: { pending: strings.releaseStatusPending, completed: strings.releaseStatusCompleted },
      icon: { glyph: "Workflow" },
    },
    parameters: z.object({}).strict(),
    execute: (_input, ctx) => releaseStatus(deps, ctx),
  });
  for (const [name, action] of Object.entries(COMMAND_TOOLS))
    bb.agents.registerTool({
      name,
      description: strings.releaseCommandDescription(action),
      presentation: {
        label: {
          pending: strings.releaseCommandPending(action),
          completed: strings.releaseCommandCompleted(action),
        },
        icon: { glyph: "Workflow" },
      },
      parameters: z.object({}).strict(),
      execute: (_input, ctx) => releaseCommand(deps, ctx, action),
    });
}
