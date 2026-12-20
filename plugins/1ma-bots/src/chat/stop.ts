// A task's turn stopped from its chat (Telegram /stop, Slack "stop"), as
// OpenClaw and Hermes do: bb's own stop, and this conversation's queued
// messages are dropped first, so none of them starts once the stop settles
// (OpenClaw #27332). The stop word itself never reaches the task.
import { inputHash } from "./turns.js";

// How long a stop that bb still reports as stopping is waited on. A
// channel handles its messages one by one, so a message sent right after
// the stop reaches the task only once it settled and starts a turn of its
// own instead of waiting in bb's paused queue.
export const STOP_SETTLE_MS = 10_000;
const STOP_POLL_MS = 250;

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
  sleep(ms: number): Promise<void>;
  now(): number;
}

export const isRunning = (status: string | null) =>
  status === "starting" || status === "active" || status === "stopping";

// Drops the queued messages `ours` names, stops the turn and waits for the
// stop to settle; returns the inputs of the dropped messages.
export async function stopTurn(
  host: StopHost,
  pluginId: string,
  threadId: string,
  ours: (hash: string) => boolean,
): Promise<string[]> {
  const dropped: string[] = [];
  for (const row of await host.queued(threadId)) {
    if (row.originPluginId !== pluginId || row.text === null) continue;
    const hash = inputHash(row.text);
    if (!ours(hash)) continue;
    await host.dropQueued(threadId, row.id);
    dropped.push(hash);
  }
  let status = await host.stop(threadId);
  const until = host.now() + STOP_SETTLE_MS;
  while (status === "stopping" && host.now() < until) {
    await host.sleep(STOP_POLL_MS);
    status = (await host.status(threadId)) ?? "gone";
  }
  return dropped;
}
