---
name: 1ma-sidebar
description: "Inspect or change the sidebar task list's layout preferences: organization mode, sort, section order, hidden groups, collapsed groups, and task row actions."
---

# Task list preferences

1ma Sidebar stores its layout preferences. Read it with
`1ma 1ma-sidebar prefs list --json`; keys are `showProviderIcons`, `showRowMetadata`, `showEmptyProjects`, `threadsPerProject`, `threadLifecycles`, `organizationMode`,
`environmentGrouping`, `groupByReadStatus`, `chronologicalSort`, `sortDirection`, `sectionOrder`,
`manualSectionOrder`, `machineSectionOrder`, `hiddenGroups` (including the
built-in `threads` group), `rowActions`,
`collapsedSections`, `collapsedProjects`, `collapsedThreads`,
`collapsedEnvironments`, `collapsedThreadSections`, `collapsedMachines`, and
`collapsedBots` (bot ids, and `bots` for the whole Bots block).

```sh
1ma 1ma-sidebar prefs list [--json]
1ma 1ma-sidebar prefs get <key> [--json]
1ma 1ma-sidebar prefs set <key> <value> [--json]
1ma 1ma-sidebar prefs reset <key> [--json]
```

`set` takes JSON; a bare word is read as a string, so
`1ma 1ma-sidebar prefs set organizationMode machine` and
`1ma 1ma-sidebar prefs set manualSectionOrder '["pinned","sections","threads"]'`
both work. A value the key's schema rejects fails with
`invalid_preference_value` and leaves the stored value alone. Every open
window applies a change immediately. Sections themselves and a task's
section are core 1ma state. List sections with `1ma task section list` and move a
task with `1ma task update <id> --section <section-id>`.

On first load the plugin copies any non-default `sidebar.*` values from
`1ma settings ui` once; after that the two are independent.

Collapsed groups stay collapsed when background tasks appear or become
unread. Their headers retain activity indicators. Opening a task reveals
its containing groups in that window only; neither opening a task nor
background activity changes collapse preferences.

`environmentGrouping` decides whether sibling tasks sharing one worktree
collapse into a single row: `"auto"` (default) groups them in every
organization except chronological, `false` never groups, and `true` always
groups. Children sharing their parent’s worktree stay directly beneath the
parent without another worktree header. `sortDirection` is `default` (each field's natural order: newest first
for dates, A–Z for titles), `ascending`, or `descending`.

With the default direction in Updated at order, active tasks come first
(newest-created first). Inactive
roots use their latest attention time; inactive children use the later of their
attention time and last status change, so successful completion moves a child
above older activity without making it unread. This applies at every nesting
level and beneath pinned roots. Reading or renaming does not move a child.

`hiddenGroups` (default `[]`) moves groups into More, the same as a group
menu's Hide from list. Keys are `threads`, `project:<projectId>`,
`section:<sectionId>`, and `machine:<hostId>` (`machine:no-machine` for the
unassigned group); `threads` applies in every organization. Pinned cannot be
hidden, hiding keeps a group's tasks, order, and collapse state, and IDs that
no longer exist stay saved without producing rows. `set` replaces the whole
list across organizations, so include existing keys to keep them hidden;
`reset` shows every group:

```sh
1ma 1ma-sidebar prefs set hiddenGroups '["threads","project:proj_example"]'
```

The header's Filter menu selects Active, Archived, or both; at least one must
remain selected. `1ma 1ma-sidebar prefs set threadLifecycles '["archived"]'`
shows archived tasks, and `'["active","archived"]'` shows both. The default
is `'["active"]'`. Archived results load in pages; use Show more at the end
of the list. The same preference is available through `setPreference` RPC.

Organized by project, the Filter menu's Empty projects item toggles
`showEmptyProjects` (default `true`). With
`1ma 1ma-sidebar prefs set showEmptyProjects false`, project groups with no
visible tasks are left out; hidden tasks and tasks shown under Pinned
do not count. A project reappears once it has a visible task.

Every write is broadcast on the plugin's `preferences` realtime channel as
`{ key, value, origin }`. `setPreference` takes an optional `origin` string
that the broadcast repeats, so an open window can ignore the echo of its own
write; CLI writes and resets broadcast `origin: null`.

`rowActions` picks up to three quick-action buttons a task row shows on
hover, left to right before its actions menu, as task action keys: the built-in
`bb--core/split`, `bb--core/copyLink`, `bb--core/read`, `bb--core/pin`,
`bb--core/rename`, `bb--core/archive`, `bb--core/delete`, the list's
`1ma-sidebar/move` (opens a section menu), or another plugin's
`<pluginId>/<actionId>`. Bare legacy ids such as `archive` and `core/<id>`
keys still work. The default is `'["bb--core/archive"]'` and `'[]'` leaves
only the menu. For example,
`1ma 1ma-sidebar prefs set rowActions '["bb--core/pin","bb--core/archive"]'`.
In the app, a task
row's actions menu has Customize actions, which turns that row's quick
actions into three editable slots in place; each slot picks an action, a filled
slot can Hide, and filled slots drag to reorder. Done, Escape, or a click
elsewhere finishes.

Organize → Rows → Provider icons toggles the icon before each task title.
`showProviderIcons` defaults to `true`; use
`1ma 1ma-sidebar prefs set showProviderIcons false` to hide them. Unknown
provider ids have no icon.

Organize → Tasks per project (By project only) picks 5, 10 or All:
`threadsPerProject` defaults to `5`, and `0` shows every task. A project
shows its first tasks in the list's order and a Show N more row that opens
the rest below them. The open task is added after the first ones when it is
further down. The Show N more row carries the most urgent state among the
hidden tasks: waiting for an answer, failed, working, unread, a message
waiting to be sent, a draft. Folding the project folds the list back. A bot's
open tasks follow the same limit.

Organize → Rows → Metadata adds a line under each task's title where plugins
draw metadata, such as GitHub PR Status's pull request number. Rows grow to
two lines only when a plugin shows something for them. `showRowMetadata` defaults to `false`; use
`1ma 1ma-sidebar prefs set showRowMetadata true` to turn it on.

Organize → Groups → By read status lists tasks that show the unread dot above
the rest, keeping the selected sort within each group. `groupByReadStatus`
defaults to `false`; use `1ma 1ma-sidebar prefs set groupByReadStatus true` to
turn it on. Parents start collapsed while it is on, without changing
`collapsedThreads`, and `environmentGrouping` is ignored. The open task keeps
its place until another task is opened.

New tasks inherit the sidebar group where creation was invoked. Pinned
creates pinned tasks; custom sections supply their section; project, machine,
and general task groups start unsectioned and unpinned. Environment rows
reuse their environment and the containing group's placement. In Pinned,
they retain the group's common underlying section for unpinning; mixed-section
groups use no underlying section.
