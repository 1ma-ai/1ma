import { useAtomValue } from "jotai";
import { experimental_useSidebarThreads as useSidebarThreads } from "@get-bb/plugin-sdk/app";
import { SidebarDraftPresenceSync } from "../app/list/sidebarDraftPresence.js";
import { sidebarThreadLifecyclesAtom } from "../app/preferences/atoms.js";

// bb looks for unsent drafts only among the threads it is given, and the
// projects' threads leave out the bots' conversations, so this gives it all.
export function DraftPresence() {
  const lifecycles = useAtomValue(sidebarThreadLifecyclesAtom);
  const { threads } = useSidebarThreads({ experimental_lifecycles: lifecycles });
  return <SidebarDraftPresenceSync threads={threads} />;
}
