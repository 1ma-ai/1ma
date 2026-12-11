import type { BotCall } from "./bot.js";
import { repoFromRemoteUrl } from "./github/names.js";
import { type RepoPolicy, isExcludedRepo } from "./repos.js";

export const BOTS_PLUGIN_ID = "1ma-bots";
export const MEMBERSHIP_TIMEOUT_MS = 5_000;

export interface CoworkerSource {
  // A task this plugin started is never the coworker's, even when someone hands it over.
  readonly ownPluginId: string;
  readonly control: () => boolean;
  readonly coworkerId: () => string | null;
  readonly policy: () => RepoPolicy;
  // The bot a task belongs to, from 1ma Coworkers.
  readonly botOf: (threadId: string, signal: AbortSignal) => Promise<string | null>;
  readonly thread: (
    threadId: string,
    signal: AbortSignal,
  ) => Promise<{
    parentThreadId: string | null;
    lifecycleOwnerThreadId: string | null;
    originPluginId: string | null;
  }>;
  readonly projectRemote: (projectId: string, signal: AbortSignal) => Promise<string | null>;
}

// A task is the coworker's when 1ma Coworkers says so within 5 s, it is a top-level task nobody
// else owns, this server is the control and its project is not excluded. Each call is checked
// anew and the membership is read last, so an assignment or a reassignment made before that read
// counts; one made while the command itself runs does not. Any failure refuses.
export async function isCoworkerTask(
  source: CoworkerSource,
  call: BotCall,
  timeoutMs = MEMBERSHIP_TIMEOUT_MS,
): Promise<boolean> {
  const id = source.coworkerId();
  if (!source.control() || id === null) return false;
  const signal = AbortSignal.any([call.signal, AbortSignal.timeout(timeoutMs)]);
  try {
    const read = async () => {
      const [thread, remote] = await Promise.all([
        source.thread(call.threadId, signal),
        source.projectRemote(call.projectId, signal),
      ]);
      return { thread, remote, bot: await source.botOf(call.threadId, signal) };
    };
    const { bot, thread, remote } = await Promise.race([read(), abortion(signal)]);
    return (
      bot === id &&
      thread.parentThreadId === null &&
      thread.lifecycleOwnerThreadId === null &&
      thread.originPluginId !== source.ownPluginId &&
      !isExcludedRepo(source.policy(), repoFromRemoteUrl(remote)) &&
      source.control() &&
      source.coworkerId() === id
    );
  } catch {
    return false;
  }
}

function abortion(signal: AbortSignal): Promise<never> {
  const aborted = new Promise<never>((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  aborted.catch(() => {});
  return aborted;
}

// The tools are offered to every task that could be the coworker's; each use is checked.
export function mayBeCoworkerTask(
  source: Pick<CoworkerSource, "control" | "coworkerId" | "policy">,
  context: {
    readonly thread: { readonly parentThreadId: string | null };
    readonly project: { readonly gitRemoteUrl: string | null };
    readonly origin: { readonly pluginId: string | null };
  },
  ownPluginId: string,
): boolean {
  return (
    source.control() &&
    source.coworkerId() !== null &&
    context.thread.parentThreadId === null &&
    context.origin.pluginId !== ownPluginId &&
    !isExcludedRepo(source.policy(), repoFromRemoteUrl(context.project.gitRemoteUrl))
  );
}
