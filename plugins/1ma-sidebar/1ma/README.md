# 1ma code in the copy of the standard chat list

Our own 1ma code is here; the bb files in the copy change only at the connection
points below. When a new bb release is ported (see `../UPSTREAM.md`), these
points are brought back in a separate commit by a three-way merge; the table is
there to check that no point was lost.

## What it does

- `BotsBlock.tsx`: the "Bots" block above the projects.
  - While there is not a single bot, the block is not drawn: the first bot is
    created on the "Bots" page. While the list is loading there is no block
    either; if 1ma Bots does not respond, the block is there, does not collapse
    and says so. Hidden bots count: with only hidden bots the block stays with
    the "N hidden" line.
  - The header is a bb group header (`TopLevelSidebarSection`) with the standard
    new chat button (`SidebarControlButton`, "New bot").
  - A bot is drawn as a bb parent chat row. On the left, the face in place of
    the chat icon; to the right of it the name and right after it the standard
    chevron (`SidebarChildToggleChevron`); on the second line the role. A click
    on the row opens the main conversation, the first one opened at the top
    level of the bot's tree. While any conversation of the bot is open, its row
    is highlighted (`aria-current`).
  - The face shows the state: a collapsed bot has in its corner the same bb icon
    as the row of its most urgent conversation (waiting for a reply, error,
    working, unread reply, queued); an expanded bot has no icon, the rows show
    the states. A draft without work stays on the row; an archived conversation
    has no icon, like its row. The state of each conversation is computed by
    `experimental_resolveThreadStatus`, as in bb rows, with drafts from
    `useDraftThreadIds` and plugin statuses from `useSidebarThreadRowStatuses`.
  - The face itself is drawn by `CoworkerFace.tsx` (SVG in the page, animations
    in `coworker-face.css`), the expression is chosen by `coworker-mood.ts`:
    while a conversation is working, waiting for a reply or has an unread error,
    the chosen one; when idle, occasionally another one for a few seconds, after
    30 minutes "unimpressed", after 2 hours "sleepy".
  - "+" and the "New task" item open the ordinary new task screen with the bot's
    label and its project. The first message is added to an empty draft. Model,
    permissions and workspace are chosen on that screen. The menu also has the
    bot settings and the action to hide or show it again.
  - The bot's conversations are a bb tree (`SectionThreadTreeItems`,
    `depthOffset: 1`), with "Done: N" below them. The rows hang on the bot's
    line, like subchats in bb: each with its own bend (`SidebarTreeBranch`), the
    line ends at the last row; `treeEnd` tells the list whether it is its last
    row. The "done" mark takes the whole branch of the conversation into "Done";
    a branch where someone is working, waiting for the user or has failed stays
    visible in full. Inside the tree, drag a conversation to the top or bottom
    edge of another row to put it before or after that row. To make a
    conversation a subchat, hold it over the middle of a row until it is
    highlighted and release. The edge of a row at another level moves the
    conversation to that level; this is also how a subchat leaves its parent.
    `BotThreadTree.tsx` sends one intent (for the edge and for the middle) to
    `bots.v2.moveThreads`: what was put where, how the panel showed each row
    (`seenOf`: parent, branch with bot bindings and marks, group) and whether
    this level was shown. The 1ma-bots server changes the order and the parent,
    and refuses if the rows are no longer the same. You cannot drag between open
    conversations and "Done": "done" has its own menu action. Only bot
    conversations have a place in the order: there is no drop hint at the edge
    of another's subchat, of a subchat the agent created itself, or of an
    archived conversation. A conversation stands under the next one in its
    branch (`bot-threads.ts`) if that one is in the same group, otherwise at the
    top level.
  - At the bottom of the block, the "N hidden" line: it shows hidden bots dimmed
    and without conversations; their conversations stay in the projects. When a
    conversation starts working, waits for a reply or receives a message, the
    server removes the "hidden" mark. The bot is visible again, and the
    conversations return from the projects under its row.
  - A chat from the list can be dragged onto a bot: onto the face, it becomes
    the bot's first conversation; onto the rest of the row, the last. The face
    and the row are dnd-kit drop targets in the same `DndContext` that drives
    dragging (`BotDrops.tsx` adds them for the time of the move);
    `thread-drop.ts` separates them from the list positions and counts only
    those visible in the scroll area. The row is highlighted and hints where the
    chat will land (`bots.v2.assign` with the shown binding of the chat). After
    the move an "Open" notification appears, the bot expands and scrolls to the
    chat.
  - Collapsed bots are stored in the synced setting `collapsedBots`, like
    collapsed bb chats; by default bots are expanded. An open conversation
    expands the block, the section and its bot, and a finished one also the
    "Done" list, only in this window; the setting does not change. A bot stays
    collapsed if the conversation was opened by a click on its row or was
    already open at load: the row is marked as current.
  - Sections (`CoworkerSections.tsx`): "+" in the header opens the menu "New
    bot / New section"; first the main list without a header, then the sections.
    A section header collapses (key `section:<id>` in `collapsedBots`) and when
    collapsed shows the combined task status icon; on hover "…" takes its place,
    and without hover (phone) a collapsed section keeps only the icon, like bb
    sections. "…" contains rename and delete. Bots and section headers are
    dragged by their own `DndContext` (`useSidebarReorderDnd`);
    `coworker-arrangement.ts` computes what a drop means, and one
    `bots.v2.arrange` with the shown order saves it. Hidden bots are not
    dragged. While the server has no sections, "+" is the new bot button.
- `use-bots.ts`: bot state shared by the block and the project filter: the list
  of bots and whose chats are whose (`bots.v1.forThreads` over the chats of the
  list and their parents). Without `1ma-bots` (no navigation item of it) or with
  the "Show bots" setting off, the list is exactly the standard one.
  - Block: while the list is loading or there are no bots, it is absent; if the
    list was not read, the block shows a warning and then does not collapse, so
    that the warning is visible; with only hidden bots the block stays with the
    "N hidden" line.
  - Project filter: chats of visible bots leave the projects only when the list
    has been read; while it is loading or not read, projects show all chats. A
    new chat appears in a project when it is known that it is not a bot's, and
    before that it is nowhere: otherwise it would flash in two places.
- `bot-threads.ts`: which bot a chat and its branch belong to: a subchat without
  its own binding goes to the bot of the nearest conversation above it, a chat
  of another bot cuts the branch off. Chats of visible bots and their
  descendants leave the projects; chats of a hidden bot stay in the projects.
- `urgent-state.ts`: which state to show for collapsed chats: the most urgent of
  those their rows would show. The face of a collapsed bot and the "Show N more"
  row use it.
- `DraftPresence.tsx`: looks for unsent drafts among all chats of the list: the
  standard search gets only project chats, and bot chats are not there.
- `WorkflowRuns.tsx`, `workflow-runs.ts`: running workflow runs (the built-in bb
  Workflows plugin) as rows under a conversation: the run name and how many
  agents are working; a click expands the agents, a click on an agent opens its
  task. Runs are the first child rows of a task, agents are child rows of a run;
  all hang on the parent's line, like tree rows. Finished runs are not shown,
  and there is no stop button: a run is stopped in the task itself. Without the
  Workflows plugin nothing is drawn.
- `workflows-enabled.ts`: the server method `1ma.workflowsEnabled`: whether the
  Workflows plugin is enabled. Only then does each visible task row ask
  Workflows for its runs (`workflowActiveRuns`, refreshed on the `runs:<id>`
  mark): otherwise a queued run, or one before its first agent, is not visible.
- `server.ts`: the "Show bots" setting and a one-time transfer of the settings
  of the standard list (`thread-list` → `listPreferences`). If it succeeded at
  load, the old `sidebar.*` are not transferred at all; if the standard list is
  not loaded yet (bb loads plugins by id), the transfer at the first read
  replaces everything except the keys that the user chose here (RPC or CLI). If
  there is no standard list or it is disabled, the transfer is not considered
  done, and the old `sidebar.*` are transferred as usual.
  Also at startup, once, it chooses this panel as the default list: only if
  nobody has saved `sidebar.threadListProvider` (revision 0), by a write with
  `expectedRevision: 0`; any saved choice stays.
- `bots/`: `contract.ts`, `limits.ts`, `avatar.ts` and `branch.ts` of the
  `1ma-bots` plugin byte for byte; `bots/same-as-1ma-bots.test.ts` checks the
  copy.

## Connection points in bb files

| File                                                                                                                                                                                                                                                                                                                                                                                                     | Change                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`                                                                                                                                                                                                                                                                                                                                                                                           | name `bb-plugin-1ma-sidebar`, description, license, `files`, `engines`, `bb.name`/`bb.description`; without `lint:type-aware` and `oxlint-tsgolint` (the repository has no bb configuration for it), with `build`                                                                                                                                                                                                         |
| `app.tsx`                                                                                                                                                                                                                                                                                                                                                                                                | slot title "1ma Sidebar", description from `strings`; `<BotDropProvider>` around `<ProjectList>` (dropping chats onto bots)                                                                                                                                                                                                                                                                                               |
| `server.ts`                                                                                                                                                                                                                                                                                                                                                                                              | `register1maSidebar(bb, createPreferenceStore(bb))` gives a `store` that remembers the user's choice; `chooseDefaultThreadList()` and `copyBuiltInPreferences()` at load (after success the old `sidebar.*` are not transferred) and in `listPreferences`                                                                                                                                                                 |
| `app/model/use-sidebar-data.ts`                                                                                                                                                                                                                                                                                                                                                                          | `useWithoutBotThreads(...)` around `experimental_useSidebarThreads`                                                                                                                                                                                                                                                                                                                                                       |
| `app/list/ProjectList.tsx`                                                                                                                                                                                                                                                                                                                                                                               | `<BotsBlock … />` after `<DraftPresence />` (instead of the standard `<SidebarDraftPresenceSync />`), the standard `collapsedThreadIds`, `collapsedEnvironmentIds` and their toggles are passed to it                                                                                                                                                                                                                     |
| `app/list/ProjectRow.tsx`                                                                                                                                                                                                                                                                                                                                                                                | `ProjectThreadTree` takes `depthOffset` (the nested tree gets the indent and step of subchat rows, and its first level is pinned right under the header), the bot block uses `SectionThreadTreeItems` (with `treeEnd`) and `SidebarTreeBranch`; `ThreadTreeNodeRow` draws `<WorkflowRuns … />` (running workflow runs) first in the child rows container, or without one, under the conversation row                      |
| `app/model/project-thread-groups.ts`                                                                                                                                                                                                                                                                                                                                                                     | `buildProjectThreadGroups(…, parentOf)`: the bot's tree is built by its branch, not by `parentThreadId`                                                                                                                                                                                                                                                                                                                   |
| `shared/preferences.ts`                                                                                                                                                                                                                                                                                                                                                                                  | key `collapsedBots`: collapsed bots and the whole block (`bots`)                                                                                                                                                                                                                                                                                                                                                          |
| `app/dnd/useSectionThreadDnd.ts`                                                                                                                                                                                                                                                                                                                                                                         | bb dragging tells `botDrop` (`1ma/thread-drop.ts`) which chats it carries and where the pointer is; in the bot's tree the edge of a row sets the position, the middle sets the parent, and both gestures are given to the bot (`botReorder.drop`, `botReorder.nest`); the row is highlighted as parent under a still pointer too (`readyNestCandidateRef`, a bb bug: without mouse movement the highlight did not appear) |
| `shared/preferences.ts`, `app/rows/ThreadRow.tsx` and their tests                                                                                                                                                                                                                                                                                                                                        | keys `1ma-sidebar/move`, `1ma-sidebar/customizeRowActions`                                                                                                                                                                                                                                                                                                                                                                |
| `skills/1ma-sidebar/SKILL.md`                                                                                                                                                                                                                                                                                                                                                                            | skill name `1ma-sidebar`, command `1ma 1ma-sidebar`                                                                                                                                                                                                                                                                                                                                                                       |
| `vitest.config.ts`                                                                                                                                                                                                                                                                                                                                                                                       | `maxWorkers: 2`, project name, `globalSetup` with a temporary folder of the run (`scripts/lib/test-temp-dir.mjs`)                                                                                                                                                                                                                                                                                                         |
| `tsconfig.json`                                                                                                                                                                                                                                                                                                                                                                                          | `1ma/**` in `include`                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PLUGIN_OVERVIEW.md`                                                                                                                                                                                                                                                                                                                                                                                     | description of the 1ma plugin                                                                                                                                                                                                                                                                                                                                                                                             |
| `app/list/ProjectRow.tsx`, `app/list/ProjectList.tsx`                                                                                                                                                                                                                                                                                                                                                    | `limit={threadsPerProject}` on the project tree (the "Tasks per project" setting); `<BotDropTargets />` in the project row; the "Show N more" row shows the most urgent state of the hidden tasks (`1ma/urgent-state.ts`)                                                                                                                                                                                                 |
| `shared/preferences.ts`, `app/preferences/atoms.ts`                                                                                                                                                                                                                                                                                                                                                      | setting `threadsPerProject` and its atom `sidebarThreadsPerProjectAtom`                                                                                                                                                                                                                                                                                                                                                   |
| `app/list/SidebarViewItems.tsx`                                                                                                                                                                                                                                                                                                                                                                          | "Tasks per project" items (5, 10, All) in the view menu when grouping by project                                                                                                                                                                                                                                                                                                                                          |
| `app/list/sidebarDraftPresence.ts`                                                                                                                                                                                                                                                                                                                                                                       | `useDraftThreadIds()`: which tasks hold an unsent draft                                                                                                                                                                                                                                                                                                                                                                   |
| `app.tsx`, `server.ts`, `shared/preferences.ts`, `app/dnd/useSectionThreadDnd.ts`, `app/list/` (`ProjectList`, `ProjectRow`, `SidebarHeaderControls`, `SidebarSectionRow`, `SidebarViewItems`, `SidebarVisibilityControls`, `ThreadSectionCreateDialog`, `TopLevelSidebarSection`), `app/rows/` (`ThreadRow`, `moveThreadAction`), `components/ui/` (`rename-session-dialog`, `thread-list-empty-state`) | visible texts about tasks are taken from `1ma/strings.ts` (task instead of thread)                                                                                                                                                                                                                                                                                                                                        |
| `skills/thread-list/`                                                                                                                                                                                                                                                                                                                                                                                    | removed: the panel's skill is `skills/1ma-sidebar/`                                                                                                                                                                                                                                                                                                                                                                       |
