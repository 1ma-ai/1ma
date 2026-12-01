import type { ChatDefaults, ChatStart, NewChat } from "./contract.js";

type Environment = NonNullable<ChatStart["environment"]>;

// bb's own environment providers for a project's folder and a separate branch.
export const WORKPLACE_PROVIDERS = {
  folder: "project-checkout",
  branch: "git-worktree",
} as const satisfies Record<NonNullable<NewChat["workplace"]>, string>;

export const workplaceEnvironment = (
  workplace: NonNullable<NewChat["workplace"]>,
): Environment => ({
  type: "provider",
  environmentProviderId: WORKPLACE_PROVIDERS[workplace],
  inputs: null,
});

const WORKPLACE_IDS: readonly string[] = Object.values(WORKPLACE_PROVIDERS);

// Like bb's composer, "last time" keeps the place and the machine, not the
// branch or the folder picked for that one conversation.
export function rememberedEnvironment(environment: Environment): Environment {
  const { environmentProviderId, machine } = environment;
  return WORKPLACE_IDS.includes(environmentProviderId) && machine?.type === "existing"
    ? { ...environment, inputs: null }
    : environment;
}

export function chatStart(settings: NewChat, last: ChatDefaults | null): ChatStart {
  const { projectId, environment, permissionMode, ...execution } = last ?? { projectId: null };
  const { execution: ownExecution, workplace, ...own } = settings;
  const chosen = ownExecution ?? execution;
  const start: ChatStart = {
    ...(projectId !== null && { projectId }),
    ...chosen,
    // A permission mode belongs to the provider it was chosen for.
    ...(permissionMode && chosen.providerId === execution.providerId && { permissionMode }),
    ...own,
  };
  // A machine and its inputs belong to the project they were chosen in.
  const place =
    workplace === undefined
      ? start.projectId === projectId && environment
      : workplaceEnvironment(workplace);
  return place ? { ...start, environment: place } : start;
}
