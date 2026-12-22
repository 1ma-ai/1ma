import type { PluginSidebarThread, PluginThreadStatus } from "@get-bb/plugin-sdk/app";

// Owner, 10.12.2026: what needs the owner comes first, then what runs by
// itself; a state with no glyph of its own never shows. A plugin's status
// ranks where the row shows it in place of the indicator.
function urgency(state: PluginThreadStatus | null): number {
  if (state?.rowStatus) return state.rowStatus.tone === "running" ? 2 : 5;
  switch (state?.indicator) {
    case undefined:
    case "none":
      return Number.POSITIVE_INFINITY;
    case "waiting-for-input":
      return 0;
    case "unread-error":
    case "queued-failed":
      return 1;
    case "unread-success":
      return 3;
    case "queued-waiting":
      return 4;
    case "draft":
      return 6;
    default:
      return 2;
  }
}

/**
 * The state that stands for threads whose rows are folded away: the most
 * urgent of the states their own rows would show, or null when they show none.
 * An archived task's row shows no glyph.
 */
export function mostUrgentState(
  threads: readonly PluginSidebarThread[],
  stateOf: (thread: PluginSidebarThread) => PluginThreadStatus,
): PluginThreadStatus | null {
  return threads
    .filter((thread) => !thread.isArchived)
    .map(stateOf)
    .reduce<PluginThreadStatus | null>(
      (best, state) => (urgency(state) < urgency(best) ? state : best),
      null,
    );
}
