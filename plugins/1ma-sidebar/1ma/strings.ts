// Every text 1ma adds to the sidebar, in one place so a translation can be
// added without searching the code.
export const strings = {
  title: "Coworkers",
  newBot: "New coworker",
  unavailable: "Coworkers are unavailable right now. Threads are in their projects.",
  newConversation: (name: string) => `New thread with ${name}`,
  newProjectConversation: (name: string) => `New thread with ${name} in a project`,
  newBranchConversation: (name: string) => `New thread with ${name} in a separate branch`,
  composerPlaceholder: (name: string) => `Message ${name}…`,
  openBot: (name: string) => `Open ${name}`,
  openFailed: (name: string) => `Could not open ${name}`,
  expand: (name: string) => `Expand ${name} threads`,
  collapse: (name: string) => `Collapse ${name} threads`,
  botActions: (name: string) => `${name} actions`,
  botSettings: "Coworker settings",
  newConversationItem: "New thread",
  newProjectConversationItem: "New thread in project…",
  newBranchConversationItem: "New thread in a separate branch…",
  hideBot: "Hide until next activity",
  showBot: "Show in sidebar",
  hiddenBots: (count: number) => `${count} hidden`,
  mainConversationStatus: (status: string | null) => `Main thread: ${status ?? "idle"}`,
  othersWorking: (count: number) => `${count} other thread${count === 1 ? "" : "s"} working`,
  unreadError: "a thread failed",
  dropFirst: (count: number) => (count === 1 ? "Make first" : `Make these ${count} first`),
  dropLast: (count: number) => (count === 1 ? "Add to end" : `Add these ${count} to end`),
  assigned: (name: string, count: number) =>
    count === 1 ? `Moved to ${name}` : `${count} threads moved to ${name}`,
  assignFailed: (name: string) => `Could not move the thread to ${name}`,
  partlyAssigned: (name: string, moved: number, total: number) =>
    `Moved ${moved} of ${total} threads to ${name}`,
  unconfirmedAssigned: (name: string, moved: number, total: number) =>
    `Moved ${moved} of ${total} threads to ${name}; could not check the rest. Reload the list to see where they are.`,
  reorderFailed: "Could not reorder the threads",
  open: "Open",
  done: (count: number) => `Done: ${count}`,
  settings: {
    showBots: "Show coworkers",
    showBotsDescription:
      "Show the coworkers block above the projects when the 1ma Coworkers plugin is installed. Off, the standard list is shown.",
  },
  migratedPreferences: (keys: readonly string[]) =>
    `copied the built-in thread list's preferences: ${keys.join(", ")}`,
} as const;
