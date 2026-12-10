// Every text this plugin shows, in one place so a translation can be added
// without searching the code. The wording is the owner's.
export const strings = {
  section: "Tasks",
  lanes: { "needs-you": "Needs you", done: "Done", running: "Running" },
  open: (title: string) => `Open ${title}`,
  lastActivity: "Last activity",
  justNow: "just now",
  minutesAgo: (minutes: number) => `${minutes}m ago`,
  hoursAgo: (hours: number) => `${hours}h ago`,
  daysAgo: (days: number) => `${days}d ago`,
  showMore: (count: number) => `Show ${count} more`,
  threadsUnavailable: "1ma tasks are unavailable. Reload the page.",
  loading: "Loading tasks…",
  focusBoardUnavailable:
    "Focus Board task status is unavailable. Turn on Focus Board and reload the page.",
} as const;
