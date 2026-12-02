import type { MessageDispatchHookContext } from "@get-bb/plugin-sdk";

export const coworkerProvider = "coworkers";

export function isNewAppThread({
  thread,
  origin,
  originPluginId,
  initiator,
  senderThreadId,
  queuedMessages,
  attempt,
}: MessageDispatchHookContext): boolean {
  return (
    attempt === "start-turn" &&
    queuedMessages.length === 0 &&
    thread.status === "pending" &&
    thread.visibility === "visible" &&
    thread.parentThreadId === null &&
    thread.sourceThreadId === null &&
    thread.originKind === null &&
    thread.originPluginId === null &&
    origin === "app" &&
    originPluginId === null &&
    initiator === "user" &&
    senderThreadId === null
  );
}

export function mentionedCoworkers(
  input: MessageDispatchHookContext["input"],
  pluginId: string,
): Set<string> {
  const ids = new Set<string>();
  const prefix = coworkerProvider + ":";
  for (const block of input.blocks) {
    if (block.type !== "text" || block.visibility === "agent-only") continue;
    for (const { resource } of block.mentions) {
      if (
        resource.kind === "plugin" &&
        resource.pluginId === pluginId &&
        resource.itemId.startsWith(prefix)
      ) {
        ids.add(resource.itemId.slice(prefix.length));
      }
    }
  }
  return ids;
}
