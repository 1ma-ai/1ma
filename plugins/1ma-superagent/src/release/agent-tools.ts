import type { BbPluginApi, PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { incidentStrings, strings } from "../../strings.js";
import type { BotCall } from "../bot.js";
import type { Actor } from "./contract.js";
import { INCIDENT_OUTCOMES, type Incidents } from "./incidents.js";
import { OUTCOME_DAYS } from "./outcomes.js";
import type { Releases } from "./releases.js";

export const STATUS_TOOL = "sa_release_status";
export const OUTCOMES_TOOL = "sa_release_outcomes";
export const COMMAND_TOOLS = {
  sa_release_stop: "stop",
  sa_release_continue: "continue",
  sa_release_retry: "retry",
} as const;
export const RELEASE_AGENT_TOOLS = [
  STATUS_TOOL,
  OUTCOMES_TOOL,
  ...(Object.keys(COMMAND_TOOLS) as (keyof typeof COMMAND_TOOLS)[]),
];

export const FINISH_TOOL = "sa_incident_finish";
// An incident task stops nothing: its own hold already stops releases.
export const INCIDENT_TOOLS = [STATUS_TOOL, "sa_release_continue", "sa_release_retry", FINISH_TOOL];
const outcomesInput = z
  .object({ days: z.number().int().min(1).max(OUTCOME_DAYS.max).optional() })
  .strict();
const finishInput = z
  .object({
    outcome: z.enum(INCIDENT_OUTCOMES),
    summary: z.string().trim().min(1).max(2000),
  })
  .strict();

export type AgentActor = Exclude<Actor, { kind: "panel" }>;

export interface ReleaseAgentDeps {
  readonly control: () => boolean;
  // Who calls, or null when the task may not use these tools.
  readonly actor: (call: BotCall) => Promise<AgentActor | null>;
  readonly releases: Pick<Releases, "act" | "agentStatus" | "agentOutcomes">;
  readonly incidents: Pick<Incidents, "finish">;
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

export async function releaseOutcomes(
  deps: ReleaseAgentDeps,
  call: BotCall,
  input: z.infer<typeof outcomesInput>,
) {
  const actor = await deps.actor(call);
  if (actor?.kind !== "coworker") return refuse(strings.notCoworker);
  const outcomes = deps.releases.agentOutcomes(actor.repo, input.days ?? OUTCOME_DAYS.default);
  return outcomes === null
    ? refuse(strings.coworkerNoTarget(actor.repo))
    : JSON.stringify(outcomes);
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

export async function incidentFinish(
  deps: ReleaseAgentDeps,
  call: BotCall,
  input: z.infer<typeof finishInput>,
) {
  const actor = await deps.actor(call);
  if (actor?.kind !== "incident") return refuse(incidentStrings.notRunning);
  if (!deps.control()) return refuse(strings.superagentInactive);
  const result = deps.incidents.finish(actor, input.outcome, input.summary);
  return "refusal" in result ? refuse(result.refusal) : incidentStrings.closed(result.outcome);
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
  bb.agents.registerTool({
    name: OUTCOMES_TOOL,
    description: strings.releaseOutcomesDescription(OUTCOME_DAYS.max),
    presentation: {
      label: {
        pending: strings.releaseOutcomesPending,
        completed: strings.releaseOutcomesCompleted,
      },
      icon: { glyph: "Workflow" },
    },
    parameters: outcomesInput,
    execute: (input, ctx) => releaseOutcomes(deps, ctx, outcomesInput.parse(input)),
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
  bb.agents.registerTool({
    name: FINISH_TOOL,
    description: incidentStrings.finishDescription,
    presentation: {
      label: {
        pending: incidentStrings.finishPending,
        completed: incidentStrings.finishCompleted,
      },
      icon: { glyph: "Workflow" },
    },
    parameters: finishInput,
    execute: (input, ctx) => incidentFinish(deps, ctx, finishInput.parse(input)),
  });
}
