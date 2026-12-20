// A task's turn stopped from its chat (Telegram /stop, Slack "stop"), as
// OpenClaw and Hermes do: bb's own stop, and the queued messages the stop
// may take back are dropped first, so none of them starts once the stop
// settles (OpenClaw #27332). The stop word itself never reaches the task.
// A message sent while bb is still stopping waits and starts once the task
// is idle: bb's pause after a manual stop does not hold it.
import { inputHash } from "./turns.js";

export interface QueuedInput {
  id: string;
  originPluginId: string | null;
  // The first text of the queued message, or null without one.
  text: string | null;
}

export interface StopHost {
  // The task's status, or null when it is gone.
  status(threadId: string): Promise<string | null>;
  // bb's stop; the status it answers with.
  stop(threadId: string): Promise<string>;
  queued(threadId: string): Promise<QueuedInput[]>;
  // A message already sent on or deleted meanwhile is no error.
  dropQueued(threadId: string, queuedMessageId: string): Promise<void>;
}

export const isRunning = (status: string | null) =>
  status === "starting" || status === "active" || status === "stopping";

// Drops the queued messages `ours` names and stops the turn, asking
// `allowed` again right before each change, since access, the task's link
// and its turn may change during every wait. Returns the inputs of the
// dropped messages, or null when a check refused and the turn was not stopped.
export async function stopTurn(
  host: StopHost,
  pluginId: string,
  threadId: string,
  ours: (hash: string) => boolean,
  allowed: () => Promise<boolean>,
): Promise<string[] | null> {
  const dropped: string[] = [];
  for (const row of await host.queued(threadId)) {
    if (row.originPluginId !== pluginId || row.text === null) continue;
    const hash = inputHash(row.text);
    if (!ours(hash)) continue;
    if (!(await allowed())) return null;
    await host.dropQueued(threadId, row.id);
    dropped.push(hash);
  }
  if (!(await allowed())) return null;
  await host.stop(threadId);
  return dropped;
}
