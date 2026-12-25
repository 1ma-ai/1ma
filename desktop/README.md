# 1ma Desktop

1ma Desktop is the bb Desktop application built under the 1ma brand. The bb
code is not stored here: the build takes an exact bb release, applies a short
series of patches from `patches/`, replaces the icons with 1ma assets and
renames bb to 1ma in visible strings (`rebrand/`, ADR-0005).
ungoogled-chromium and Linux distribution builds work this way, for example:
you see exactly what we changed, and the move to a new bb release comes down to
changing the tag.

## Files

- `upstream.json`: the bb repository, the release tag and the commit that it
  points to. The script refuses to build if the tag was moved. The optional
  `seriesBase` is the bb commit on which the series was exported, if the tree is
  prepared on another release (a trial build): preparation downloads it too, so
  that a patch with a changed context applies with a three-way merge.
- `patches/`: the 1ma patches in the `git format-patch` format, one topic per
  file. Every patch keeps the bb tests green.
- `scripts/prepare.mjs`: prepares the tree for the build. It downloads the bb
  release, applies the patches (`scripts/series.mjs`; it skips the patches that
  do not apply, tries the rest and lists all of them with their files),
  replaces the icons, renames bb to 1ma, checks the result against the
  inventory and writes `1ma-provenance.json`. `--no-rebrand` prepares a tree
  without the rename, `--update-rebrand-lock` rewrites the inventory.
  Right after the patches it runs the bb generator
  (`packages/plugin-registry/scripts/build-registry.mjs --check`) and stops if a
  patch changed a component, but the rebuilt `packages/plugin-registry/r` was
  not included in it: run the generator in the bb tree and add this build to
  that patch.
  After the patches, before the rename, it checks the bb corners and shadows
  against the inventory `design/inventory.json`; `--update-design-lock` rewrites
  it. During the rename it points the component registry of new plugins
  (bb `plugin-scaffold.ts`, `scripts/registry.mjs`; the expectation of its test
  is a `testReplace` entry with `<oneMaCommit>`) to `registry/r/` of the 1ma
  commit from which the tree is prepared, and checks `registry/r/` against the
  registry built from the patched sources; `--update-registry-lock` rewrites it.
  The link opens only when this commit is on GitHub: a build from a commit that
  was not pushed copies the starting components, but `npx shadcn add` does not
  work in it.
- `rebrand/`: the rename rules and the inventory of lines, see
  `rebrand/README.md`.
- `design/`: the inventory of corners and shadows, see `design/README.md`; the
  steps by role themselves are in `docs/design-system.md`.
- `registry/r/`: the component registry for plugins made in 1ma: a copy of
  `packages/plugin-registry/r` of the prepared tree, not edited by hand.
- `package.json`: preparation tools (TypeScript to parse the bb sources) and
  tests of the rules: `pnpm --filter 1ma-desktop-tooling run test`.

## What the patches change now

1. The application name 1ma, the identifier `ai.1ma.desktop`, the names of
   installers and executables, the update channel `1ma-ai/1ma`.
2. Data in `~/.1ma`, so that 1ma and bb can live side by side; telemetry is off.
3. An unsigned Mac build does not install updates itself, it only checks whether
   there is a new version (`desktop-version.json` in the `desktop-latest`
   release): macOS does not let you install an update without an Apple
   signature.
4. The window title and the web application name are 1ma.
5. A build without a Developer ID certificate is signed ad hoc: without any
   signature, a Mac on Apple Silicon calls the downloaded application damaged.
6. The request to star the repository on GitHub (the GitHub Star plugin, added
   in bb 0.49) is off by default, and when turned on it asks for a star for the
   1ma repository (a rename rule).
7. Built-in plugins have the application icon, not the bb avatar on GitHub.
8. The server updates itself from 1ma releases, not from the `bb-app` npm
   package (there it is the package of bb itself): it takes the version from
   `server-version.json` in the `desktop-latest` release, and the package
   `1ma-server-<version>.tgz` from the `desktop/v<version>` release, after
   checking it against that release's `SHA256SUMS`. The variable
   `ONEMA_UPDATE_COMMAND_PREFIX` runs the update's `npm install` through a
   wrapper, for example through a resource limit. Exit code 75 from the wrapper
   means that the installation did not run (the queue is busy): the update is
   postponed without a failure record, and the automatic update repeats it at
   the next check.
9. A Codex that was updated between requests continues the same thread in a new
   process. bb keeps one `codex app-server` process per thread; on a Mac,
   Homebrew replaces the link to the folder of the new version during an update
   and removes the old one, and npm on Linux puts a new file at the same path.
   Before a turn, if the thread has no open turn, the bridge checks the file
   from which the process was started, and if it was replaced, opens the thread
   through `thread/resume` with the same ID, history, `CODEX_HOME` and
   connection to the account pool. A vanished file (the update removed the
   version from which the process was started) also counts as a replacement. A
   running turn is not interrupted and not repeated. The patch came from PR #3
   (Codex on a Mac); the test was extended to an update through npm and to a
   removed file. 1ma does not release Windows builds; there the bridge does not
   check the file.
10. When Codex goes through Account Pooler, its own request retries are off
    (`request_max_retries=0`): only the pool repeats a request and moves it to
    another account, and Provider Retry repeats a whole turn. Before, on network
    timeouts, three layers of retries multiplied to about twenty minutes. The
    Codex retries of a broken stream remain: the pool does not resume a stream.
11. The usage card opens on the "All locations" place: all subscriptions from
    shared sources (Account Pooler) and from connected machines in one list, a
    subscription with a known account identifier once (as inside a place, the
    entry of the shared source wins). Before, the pool and a machine were
    different places, and a subscription that exists only in the pool was not
    visible next to the others. The key of the remembered place became `v2`, so
    that after the update the card opens once on "All locations".
12. Built-in plugins (among them the Codex and Claude Code providers) load
    before the installed ones. bb loads plugins one by one; before, the order
    was alphabetical, and a plugin installed from a folder, which bb rebuilds at
    the first start of every new version, held all the following ones: on a Mac,
    after an update, Codex and 13 more plugins waited for minutes. Inside each
    group the order is as before, alphabetical.
13. The 1ma plugins (Brand, Theme, Server Switcher, Auto Updates, Bots,
    Sidebar) are built into the application: they are present right after
    installation and update together with it.
    They live in the 1ma repository, not in the bb workspace:
    `scripts/embed-plugins.mjs` builds each one, after the bb dependencies are
    installed, with the standard `prepare-bundled` of this tree and puts it into
    `.1ma-plugins/<name>/.bundled-runtime` (outside `plugins/`, which holds only
    bb sources) together with the files from the `files` field (brand icons,
    theme CSS); the list is `embedded-plugins.json`, it is checked against the
    patch list.
    A built-in plugin does not replace a previously installed copy of a plugin
    with the same id (from git or from a folder): bb keeps the copy and writes
    about it to the log. So a plugin that is going to become built-in is not
    installed on a server from a folder in advance
    (`scripts/release-linux.mjs --add`): removing the copy erases its settings.
14. The bb cloud plugins (`bb-account`, `bb-ai`, `connect`; bb removed
    `connect-next` in 0.51.0) are not installed in 1ma, so that data does not go to the bb cloud. There is one list,
    `BB_CLOUD_PLUGIN_NAMES` in `@bb/domain`, read by the server and by Desktop.
    The plugin code stays in the tree: the list of built-in plugins for the bb
    catalog generator does not change, only the list that 1ma installs changes
    (`SHIPPED_PLUGINS`), so 1ma does not edit the default state of these
    plugins. When the data folder came from bb (the move below), bb itself
    removes the rows of these plugins at startup (`removeUnbundledBuiltins`);
    for these four, the plugin storage and the folder `<data>/plugins/<id>`,
    which holds the sign-ins to the bb cloud, are also removed; a cloud plugin
    that the user removed earlier is erased the same way. Desktop without
    connect does not start account server synchronisation, session refresh,
    machine registration and the sign-in window, so there is no "Sign in to bb
    Connect…" item and the connect code does not contact getbb.app; a saved
    connect server is dropped when the server selection file is loaded and
    cannot be selected. A server that was transferred through connect does not
    open: the transfer page explains this and offers only to choose another
    server. The AI settings do not mention the bb cloud. The protection of the
    server selection file is here too: bb treats any read error as a missing
    file and, at the next edit, writes an empty list over the saved servers; a
    file that exists but could not be read is not overwritten until the next
    start (edits live in memory, the transfer to a direct server will repeat).
15. Help links lead to 1ma pages: "How to uninstall" to `docs/uninstall.md` in
    the 1ma repository, "What's new" to the 1ma release on GitHub
    (`desktop/v<version>`). The built-in bb changelog panel is removed: it read
    the bb changelog. The "Community" and "Mobile" settings sections and the
    mobile application button in the sidebar footer are hidden while 1ma does
    not have them; the direct address of a section opens General. The "Report a
    bug" button in the footer opens a new issue in the 1ma repository, where the
    forms in `.github/ISSUE_TEMPLATE/` and the note `docs/filing-issues.md`
    meet it.
    The other links that led a 1ma user to bb are changed by the rules in
    `rebrand/rules.json`: "View License" in the Help menu opens
    `desktop/LICENSE` with the 1ma and bb licenses, "Setup guide" at Local
    editor integration opens `docs/local-editor-integration.md`, the install
    button for a missing bb-harness program opens a new 1ma issue, and the
    plugin template and the hint in the SDK types call bb the base of 1ma next
    to the address of its sources. The links to bb that remain, and the reasons,
    are listed in the section "Links to bb that remain".
16. "Continue in new chat" passes the id of the source chat to the server: the
    new chat stores `sourceThreadId` with an empty `originKind`. Before, the
    link was only a mention in the draft, which the user can erase, and plugins
    could not tell a continuation from a new chat (1ma bots need this so that a
    continuation stays with the same bot). Nothing is copied: the history, the
    provider session and the branch point are still only in `fork`; a hidden
    chat is archived together with its source only if it is a `fork`.
17. Codex on macOS and Linux is installed by its own installer, and updated with
    the `codex update` command of the very copy that 1ma checked. bb installed
    and updated Codex with `npm install -g` through whatever npm was found on
    the machine ("Update" was shown when a new version came out or the installed
    one was older than the minimum): without Node, Codex could not be installed
    at all, and for a copy that this npm has no right to replace, the update
    ended with an `EACCES` error (this happened on a Linux server). The Codex
    npm package is a Node script, so an own npm inside 1ma would not solve this.
    Now:
    - the installation downloads the Codex installer from its site with the
      `curl` that was found and runs it without questions
      (`CODEX_NON_INTERACTIVE=1`); an interrupted download runs nothing. Node and
      administrator rights are not needed: Codex goes into `~/.codex` (or
      `CODEX_HOME`), the command into `~/.local/bin` (or `CODEX_INSTALL_DIR`),
      and the installer adds this folder to `PATH` in the shell profile;
    - the installation does not start, and names the reason, when it would not
      leave a working Codex: there is no `curl`; `CODEX_HOME` is set to a
      relative path; the found Codex does not answer `codex --version` and is
      not where the installer puts the command (a new copy will not replace it);
    - an installed Codex is one that answered `codex --version` (bb considered
      any found file installed);
    - "Update" runs `update` by the full path of the checked file: Codex itself
      chooses the update method (own installation, npm, bun, Homebrew) and
      explains a failure. The `update` command appeared in Codex 0.126.0; an
      older one is not offered an update, and the settings page shows that it
      must be updated by hand;
    - on Windows, installation and update stay as in bb (npm).

    Known limits: the number of the latest version is still asked from the
    machine's npm, so without npm "Update" appears only for a version older
    than the minimum; the settings page labels the update method with the first
    word of the command.

18. Turned-off automatic installation also stops an update that the server
    started itself. In bb, the update check read the setting once, before the
    request for the release address (it waits up to 5 seconds for an answer),
    and scheduled what it found even if automatic installation was turned off in
    that time; turning it off removed only an installation that was still
    waiting for idle, and one that had started to download restarted the server
    when it was ready. Now the setting is read again before an automatic
    installation is scheduled, and turning it off also releases an automatic
    installation that is already starting: it stops before the server restart,
    is no longer scheduled, and the server is not restarted. With an
    installation that a person asked for (from the settings or with a command),
    everything is as in bb: turning off does not touch one that started to
    download, and removes one that is waiting for idle.
19. A build older than the one that already ran on a data folder does not erase
    the data of built-in plugins that it does not know. The server records in
    the data folder the newest application version that opened it. At startup bb
    removed a built-in plugin that is not in its build together with the record,
    settings, schedules and secrets, so rolling the server back to a build from
    before the release that built a plugin in erased its data. Now the older
    build leaves everything for the newer one: such a plugin does not load and
    is shown as disabled with a reason. The bb cloud plugins are removed as
    before (item 14). Only a build that already has this patch gives the
    protection: releases before it still erase such data.
20. The server launcher program (`bb-app` from npm, it starts the server on
    Linux) does not lose a stop signal that arrives while it waits. bb looked at
    the signal only before reading the state file after code 75; a stop that
    arrived while the program was taking the data folder, was reading the state
    file before the first start, or was reading the recorded version after code
    75, was not taken into account, and the server started. Now the signal is
    checked after the last wait before every start. The start from bb sources
    (`source-shim.ts`) works the same way, but 1ma does not ship it, and it is
    not touched.
21. The terminal command is called `1ma` (stage 3 of the rename): the CLI
    program, the command file of the machine service, the shortcut in the data
    folder and `BB_CLI` give `1ma`, and `bb` stays next to it as a second name
    for a month (one list of names per module). The "Install CLI" button
    installs only `1ma`, so 1ma and a regular bb on one computer do not share a
    command. The command lookup (`hostToolchain.resolve`) finds both names.
    Branches of new threads are `1ma/` by default (a prefix set in the settings
    stays). Messages between threads are marked `[1ma message from thread:…]`;
    the parsing of the mark and the feed also accept the old `[bb message …`,
    and a `1ma thread tell` call is shown as a message. The texts about the
    command are changed by the rename rules, not by this patch.
22. A collapsed finished turn is shown as in Claude and ChatGPT: everything that
    the agent says to the person stays visible, only the work steps are
    collapsed. bb hid in the collapsed block the intermediate texts of the main
    agent (with pictures and mockups), answered question cards and, in Claude
    Code with background helpers, all answers of a turn except the last one. Now
    these are visible as separate rows in order: every text of the main agent,
    every question card with the person's answers, every plugin form and every
    created picture, and also everything that bb showed before (the person's
    messages, the last answer and what comes after it). Commands, tool calls,
    file reads and edits, search, helpers, agent and system messages,
    intermediate errors, warnings, granted permissions and plan steps between
    two visible messages collapse into one block. A turn that has nothing
    visible before the last answer stays one collapsed block, as in bb. Helper
    texts do not belong to the main agent's turn and stay inside their step.
    Running turns and the `flat` mode do not change; turns saved earlier are
    shown by the new rule when read. An expanded block shows exactly its steps:
    the server reads the whole finished turn for it and finds the block by both
    of its boundaries, so a step that started before a text and ended after it
    (a background helper) does not get into the neighbouring block; a turn is
    also divided into blocks by the messages queued for the next turn, in the
    same way as in the feed. The price: in a turn whose events are larger than
    4 MiB, an expanded block shows shortened step outputs, even if its own steps
    would fit. A block that comes after the end of a Claude Code run (the
    `turn/mainRun/updated` event in the `idle` state) starts from this end, if
    there is no message queued for the next turn between them, so the blocks of
    one batch of messages (a helper's report, a person's message, a report of
    another helper) usually do not coincide in boundaries, and the work after
    such a message stays under it. A rare case remains: there is already a
    visible row between the end of the run and such a batch, or the provider has
    no end-of-run event; then the blocks of the batch get the same boundaries,
    and the expanded block of the second report shows the steps of the first
    one. A full fix (the application requests a block by its number) changes the
    application contract and is postponed. A request with boundaries that match
    no block is answered for the requested interval, as before.
23. In an OpenCode task started in full access mode, the steps of a helper
    (subagent) do not get into the main agent's chat. Without this, OpenCode
    passes the helper's updates into the main ACP session, and bb glued the
    helper's text into the main agent's answer: the answer broke off, the
    helper's text appeared inside, and the rest of the answer became a second
    message. Now such a session, when it connects, asks OpenCode to send the
    helper's steps as a separate notification
    (`opencode/child-session-updates`), which bb does not show; the main agent
    gets the helper's report from OpenCode itself, as before. A permission
    request from a helper comes into the main session with its mark and is
    allowed once, like any request in full access, but without a link to an
    action of the main agent (otherwise it would rewrite the row of an open
    action of the main agent of the same kind); a request from another session,
    or one that arrived when the mode had already changed, is cancelled. In
    another mode, with other agents and during the model probe, everything is as
    in bb, so there the answer still breaks off. If OpenCode is needed not in
    full access, a separate piece of work will replace this: helper steps as
    separate rows and its permission cards.
24. The design tokens are in the bb base, not in a palette, so they are the same
    with any palette, and plugins built on this tree get them. The roundings are
    the t3code scale under the bb step names at `--radius` 8px: sm 4, the new
    step compact 6, md 8, lg 12, xl 16. The shadows are the t3code values by
    role: controls xs, popup menus md, dialogs lg, notifications xl, the input
    field lift and the new step banner for what lies on the input field and
    above it. Text sizes stay as in bb. The `cn` helper, which merges classes,
    knows the compact, lift and banner steps, so a class passed to a component
    replaces its step instead of losing to it. Theme Preview shows the rounding
    steps by the same formulas as the application. The copy of the application
    roundings for the phone (`apps/mobile`) and the theme created from
    `theme.css` follow it, so that the bb tests stay green.
25. Every element of the application, the shared components and the built-in
    plugins takes the rounding and shadow step of its role according to the
    tables in `design/README.md`: menu items, badges and small controls sm;
    sidebar and list rows, tooltips and compact switches compact; controls,
    menus, code and diff blocks md; cards and settings groups lg; dialogs, the
    input field and the cards on it and above it xl. Outlined controls get the
    inner line of t3 and lose the shadow when pressed, open or disabled; filled
    buttons get a shadow of their own color under a light highlight. The
    component catalog for plugins (`packages/plugin-registry/r`) was rebuilt
    from these sources.
26. The colors of task states are tokens of the bb base (`--status-working`,
    `--status-input`, `--status-unread`, light and dark modes), the same with
    any palette and muted next to text (saturation not higher than 0.16 in light
    mode and 0.12 in dark mode): a working task is blue, one waiting for an
    answer is amber, an unread answer is a green 6px dot; the queue and an error
    stay as in bb. The task state icons take them wherever bb draws them,
    including the rows of child tasks above the input field. The phone gets the
    same utilities.
27. A pinned sidebar row (a parent task while its child tasks are scrolled; a
    project; a section header) covers everything that scrolls under it, together
    with the rounded corners: behind the row lies one layer of the sidebar color
    that repeats its rounding and covers the strips above and below it instead
    of the former `::before` and `::after`. Without it, a highlighted child task
    showed through in the corners and as a strip under the row. The copy of the
    row in the `1ma-sidebar` plugin gets the same layer.
28. The send and stop buttons in the input field are round, as in t3: one shared
    shape `SEND_SHAPE_CLASS` (`@bb/shared-ui/send-shape`) for send, for voice
    input when it is the main action, and for stop. When the field has text, the
    menu arrow joins the send button, and together they become one capsule; a
    send button with a label is also a capsule. On a phone there is no arrow,
    the button stays a 40px circle, and the menu opens with a long press. The
    voice recording buttons (cancel, stop with text insertion and send by voice)
    are also round, in the input field and in the field of an answer to an
    agent's question: they have one shared shape `VOICE_CONTROL_CLASS`
    (`apps/app/src/components/promptbox/voice-control.ts`). The other buttons of
    the field keep their own rounding step.
29. The muted switches in the input field and below it (model, environment,
    machine, branch, project, session settings and the same ones in environment
    plugins) are gray at rest and take the text color under the pointer and
    while their list is open, as in t3. There is one rule, the shared class
    `OPTION_MUTED_CLASS_NAME`; a label that cannot be clicked (`OptionDisplay`)
    stays gray. A label inside such a switch (branch, "Current (main)", "Branch
    from:") does not set its own color and takes the color of the switch as a
    whole. The component catalog for plugins was rebuilt.
30. Tree rows in the sidebar hang on the parent's line, as in t3: a child row
    starts to the right of the line (the row indent is the depth step, the
    shared rule `getSidebarTreeRowStyle`), every child row enters the line with
    its rounded bend at the middle of its height, the line does not cross rows
    and ends at the last child. The row itself draws the bend and the line
    (`SidebarTreeBranch`), so they are correct also for a pinned row, and for an
    environment, a section and an attachment preview row. The copy of the list
    in the `1ma-sidebar` plugin gets the same, together with bot conversations,
    "Done", "Show more", workflow runs (the first child rows of a task) and
    their agents.
31. Typing and file dragging as in t3. A letter, digit or sign typed when the
    focus is not in a field, not in the terminal, browser, question card, dialog
    or plugin page moves the focus, still during the key press, to the input
    field nearest to the place of the click (in a side chat, to its field) and
    is typed there; keyboard shortcuts do not change. Files dragged over a task,
    over the home page of a new task or over a plugin page outline the whole
    panel with a dashed frame of the `primary` color with the badge "Drop files
    to attach" in the middle (`ComposerFileDropZone`, see item 37) and are
    attached to the nearest input field, wherever they are dropped. Of two
    drafts of one panel (editing a queued message and a reply), it takes the one
    where the cursor was last; a field hidden by a question card takes no files.
    The drop goes through `fileDrop` of the input field editor (a new member of
    the `ExperimentalComposerEditor` contract), so it is undone in one step,
    like a drop on the field itself. The patch carries its own tests.
32. Command rows in Claude Code tasks are labelled by default with the short
    description that Claude itself gives to a command ("List files in current
    directory"), not with the command text. This is the ready bb setting
    "Command descriptions" of the Claude Code plugin; the patch changes only its
    default value to "on". The turned-off setting brings back the command text;
    a permission request always shows the command itself.
33. Everything that sends a message or a typed answer to the agent is round
    everywhere, as in t3: besides send and stop in the input field, these are
    "Next" and "Submit" in a question card, "Send now" in the queue, "Schedule
    send" in the delayed send window, the comment arrow in tasks, "Submit" in Pi
    text answers and "Submit response" in an MCP form. There is one shape,
    `SEND_SHAPE_CLASS`; it moved from the input field plugin into the shared
    components (`@bb/shared-ui/send-shape`), and the copies of forms in the
    component catalog for plugins take it from there. The other buttons in the
    cards above the input field are also round (item 36), question tabs are on
    the `compact` step, as the design system says.
34. Cards in a conversation are on the card step (12 px), as in t3: the browser
    preview, document and task cards (together with their loading placeholder,
    the "not found" card and the focus frame), notifications of embedded pages
    and document links, the workflow card. The page inside the browser preview
    got a regular frame and a 4 px corner: the card corner minus its 8 px
    padding. Code, edit, terminal and diagram blocks stay on the code step
    (8 px). Loading placeholders repeat what they replace and are drawn only by
    the shared `Skeleton` (the placeholders of the first run and of the
    Conductor chat list were moved to it): a text line 4 px (its default corner,
    as in t3), a message bubble 16 px, icons round, a button and a field the
    button step, a card the card step, a sidebar row `compact`. A bb test scans
    the sources: a square placeholder always sets the shape of an icon or a
    button, and only `Skeleton` pulses.
35. The other bb corners took the step of their role by the design system. Cards
    and notifications are on the card step (12 px) everywhere: errors and
    warnings in the cards above the input field, in dialogs, settings and
    plugins, settings groups, panels in the dialogs for connecting a machine and
    a plugin, empty states, resource panels (`ResourceDetailPanel`). Activity
    rows (`activityRowClass`), MCP form answer options, list rows and pill tabs
    are on the `compact` step; badge icons are `sm`. The focus frame of a
    resource card repeats the card corner (`rounded-[inherit]`). Sizes outside
    the scale (`rounded-[Npx]`, bare `rounded`) are removed: small marks up to
    12 px (the legend squares of a chart and of the edit counter, parts of a
    drawn icon) got the new step `xs` (`--radius` − 6px, 2 px), which, like the
    others, follows the theme `--radius`; the theme preview shows it together
    with the others. Toasts stay on the button step (8 px), as in t3. Task board
    cards and their placeholders, scene thumbnails in the plugin overview, the
    badge of a failed voice recording and the settings group in the plugin
    reference are on the card step; the Conductor project avatar is round; the
    colored project squares in tasks (10–12 px) are `xs`. The scale steps now
    also exist as variables at run time (`--radius-md` and others, a static
    theme block), so inline styles and plugin CSS take a step, not a number:
    the theme preview, code, pictures and mentions in the note and task editors,
    the window of comments on a page in the browser (its field and buttons 8 px,
    labels 4 px, marks round). A tab inside a tab list stays 8 px (the list
    corner 12 minus the padding 4), the empty "no edits" frame is 8 px, like the
    edit frame that it replaces. A bb test scans the sources: a corner is always
    a step of the scale from `theme.css` (or `none`, `inherit`, the corner of
    the application window) in any class notation and in inline styles and CSS,
    a mark up to 12 px is `xs` or a circle, and a tinted notification is not
    rounded like a button.
36. All buttons in cards on the input field and above it are round, the main one
    is marked by fill, not by shape: "Back", "Cancel", "Stop turn", consents
    ("Allow", "Deny", "Decline", "Accept", "Yes", "No"), edit and delete in the
    queue, card expansion, banner actions, "Stop" for background commands and
    the PR merge button. There is one rule: the card shells
    (`PendingInteractionShell`, `PromptStackCard`) are marked with
    `data-composer-card`, and the shared `Button` inside such a mark is round
    (`in-data-composer-card:rounded-full`), so a new button in a card, also in a
    plugin card with a copy of the button from the component catalog, is round
    without its own class. A card assembled by hand without these shells (the
    cards of the Workflows plugin) sets the mark itself. Hand-drawn buttons in
    these cards got `rounded-full`. The context card menu stays on the button
    step: the same button stands in the conversation header. Rows and segments
    (expandable rows, list rows, answer options, full-height edge segments) stay
    on the row step. The rest of the application does not change: buttons on the
    button step (8 px).
37. File dragging and sending as in t3, in the 1ma style. In the middle of the
    dashed frame of a panel stands the badge "Drop files to attach" with a paper
    clip: round, with a `border` frame, the field background and the menu shadow
    (`shadow-md`), the clip muted. The input field itself is no longer
    highlighted under files: there is one hint, at the panel, and a drop on the
    field still attaches the files. An input field that is not in any such panel
    (for example, on the new plugin page) shows the same frame with the badge
    over itself (`ComposerOwnFileDropHint` in `ComposerRoot`), so every field has
    a hint. The send button shows an up arrow (`ArrowUp`) instead of the return
    arrow: in the input field, in voice recording, in the theme preview and in
    the plugin reference, where the send button is now also round, like the real
    one.
38. A sidebar without the icon rail. The automatic choice of navigation draws the
    built-in "Top list" (`navigation/top-list`, it registers before "Rail"):
    above the task list there are only the New task and Search tasks rows, the
    rest (Plugins, Skills, Automations and plugin panels, for example Bots and
    Releases) is hidden until it is turned on in Settings (see the patch about
    the sidebar without More); a plugin panel that appears later is also hidden.
    Settings stands at the bottom of the sidebar. A saved list of rows stays as
    it was, new rows are not added to it by themselves; a previously chosen
    "Rail" also stays. You can bring the rail back in Settings →
    Appearance → Navigation or with the command
    `1ma settings ui set sidebar.navigationProvider navigation/rail`.
39. The card text is not pressed against the edges when it wraps. The header of
    a card above the input field (questions, permissions, plugin forms) gives
    the padding to the title itself, so there are 12px above and below the title
    both on one line and on several. The form under the header does not repeat a
    question that already stands in the header, at any density:
    `promptShownAbove` now names the text above the form everywhere it stands.
    The agent rows in Settings → Updates give padding to their text the same
    way.
40. A sidebar without More, as in Orca. The More row and its menu are gone.
    Hidden sections are turned on and reordered in Settings → Appearance →
    Interface → Sidebar navigation: every section has an icon, a name, a switch
    and a drag handle, as in the neighbouring Sidebar footer block (both blocks
    have one shared row). A plugin panel that appears later is visible there
    turned off. A right click on a row offers Hide from sidebar and Sidebar
    settings…, which opens this block; the Customize navigation popup is
    removed. Search in Settings finds the block by the name Sidebar navigation.
    `actions.openCustomize()` in the SDK opens the same block. Badges of hidden
    sections are not shown until the section is turned on.
41. The `1ma` command for agents runs on the same runtime that 1ma itself runs
    on, not on the first `node` in PATH. The built-in command
    (`host-daemon/dist/1ma`) starts with `#!/usr/bin/env node`, and `BB_CLI`,
    `BB_CLI_DIR` and the folder in the agents' PATH pointed straight at it. The
    Claude Code and Codex shells rebuild PATH through `/etc/profile` when they
    log in, and on a server with a system Node 20 the commands `1ma task …` and
    `1ma provider models` failed with `union is not a function`. Now the launch
    writes wrappers `1ma` and `bb` into `<data folder>/cli/<fingerprint>`, of the
    same kind as `<data folder>/bin/1ma`; the fingerprint is taken from the
    content of the wrapper, so two installations with a shared data folder (the
    background service and the application) do not overwrite each other's
    wrappers. The wrappers run the built-in command with the runtime of the
    launch itself (Electron as Node in the application, the AppImage itself in
    an AppImage), and the server, the daemon and through it all agents get this
    folder. The wrappers set `BB_CLI_REEXEC=1`: they are the `BB_CLI` to which
    the official entry points restart. Windows does not change for now: there
    `BB_CLI` stays the built-in file.
42. A long question stands in the card once, in full in the header. Providers
    cut the question header to 160 characters and add "…", so the header and the
    question in the form differed and the form repeated the question under the
    cut header. If the only question of a form starts with the cut header, the
    form passes it in full through the host's `registerPromptAbove`: the header
    shows the whole question, the form skips it. The same applies in the card of
    child tasks at the parent.
43. The 1ma sign where bb drew its own. The `bb-mark.tsx` component of the
    shared library draws the squares of the 1ma icon
    (`plugins/1ma-brand/assets/icon.svg`) instead of the bb sign, so the bb sign
    does not appear where bb draws it with code rather than with a file.
44. A sent message is a fill without a frame, as in t3. The bubble is not wider
    than 80% of the column, 12px on all sides; a short message takes the width
    of its text. The field for editing a message takes all 80%, and on a phone
    the whole column. The quote at the top of a side chat got the same corners,
    its padding is the same as before (6px). The drawn examples in the Plugin
    API docs have no frame and the same width, with the former compact padding.
45. Shared sizes where they were not kept. A row in "Settings > Appearance >
    Sidebar navigation" toggles with a click on the whole row, not only on the
    switch, and there is no line under the last row. The drag handle and the
    project arrow on a phone have a 40px tap target, loading rows are the same
    height as tasks. The task details card in a narrow window has the shadow of
    popup windows.
46. The input field, forms and buttons. Letters typed outside a field go into
    the field of the area where you worked last, also after Escape in a side
    chat or when a button clicked there disappeared. A question that is already
    fully visible in the card title is not repeated under it, if bb draws it
    with the same letters, without markup (the form learns this from the
    Markdown parsing of bb itself, `isPlainText`); Pi and MCP requests, where the
    text is always plain, are not repeated either. There is one "Drop files"
    hint in a nested chat. Card buttons are round on a phone too. The send button
    with a menu is raised as one button. Fields without a frame
    (`UNFRAMED_FIELD_CLASS`) do not draw the inner line. The provider tabs in
    the model picker show keyboard focus. Explanations in settings and hints in
    empty fields are gray at full strength, as in t3, without the extra muting
    of bb. Errors in 1ma plugins are written in red for text
    (`text-destructive-text`), a long list item is not wider than the page.
47. Step rows in the chat are readable. bb faded finished steps, groups and
    turns to 40%; now they keep their own gray color. A step with an error is
    red as a whole, icon and text, and in a collapsed group only the error count
    is red. Interrupted and rejected steps are gray.
48. At startup the server checks `/etc/1ma-managed-sign-in`. Only if the file
    does not exist, sign-in depends on the settings. If the file exists or the
    check failed, sign-in is required and cannot be turned off in Devices.
    When a session ends, 1ma offers to ask the administrator for a new link.
49. In Settings → Providers you can sign in to Claude Code or Codex also after
    the first setup. The Sign in button and the sign-in form are the same as at
    the first run.
50. Without the icon rail 1ma on a Mac takes the whole window. There bb draws the
    application as a card inside a window frame: strips on the left, right and
    bottom and a row at the top. When the navigation is a list, the sidebar now
    runs the full height of the window, as in a browser, and one line separates
    it from the chat. The window buttons stand in one row with the sidebar button
    and the "back" and "forward" arrows; what a page puts into the top row of the
    sidebar (the search in Settings) gets its own row below. With the icon rail
    bb's frame stays: without its top row the edge of the rail ran up to the top
    of the window, through the window buttons. The tabs of a right panel opened
    to full width start after the sidebar button: in a regular window, in full
    screen and in a browser.
51. A queued message arrives even if the sending task was deleted in the
    meantime. bb checked the sender a second time at delivery, so such a message
    did not leave on its own or by "Send now", and its text was lost. Now the
    sender is checked when the message is put into the queue, and the delivered
    message is signed with the number of the deleted task. The server still does
    not accept a new message from a deleted task.

The series was reduced: removed are the move from installed copies of 1ma
plugins and the tool for rolling back to versions before the built-in plugins
(the move is complete), the cleanup of the saved
bb connect sign-in in Desktop and a separate patch about the default state of the
cloud plugins (the `SHIPPED_PLUGINS` list replaced it). Patch numbers shifted
after this, so code and texts refer to a patch by topic, not by number.

Patches that grew out of the settings of one machine are not taken into the
series: their cause is solved in the environment (this is how the patches about
Claude usage and about update retry were removed). Every patch gets more
expensive with every bb release, so the series holds only what 1ma does not work
without, what fixes a bb bug or clearly improves bb for 1ma, and every new patch
or change to one needs a maintainer's consent (the rule in `AGENTS.md`).

Icons are taken from `brand/` and `plugins/1ma-brand/assets/` (see
`scripts/prepare.mjs`). The bb sign is drawn both by SVG icons and by the
`bb-mark.tsx` component: the icons are replaced through the asset map, the
component by its own patch in the series. `scripts/brand-marks.mjs` stops the
preparation if a shipped file still contains the outline of the bb sign, if the
component differs from the squares of `plugins/1ma-brand/assets/icon.svg`, or if a
shipped picture (PNG, ICNS, SVG and others) appeared, changed or disappeared
compared with the inventory `rebrand/images.json`: this way a sign that a new bb
release brings does not get to the user.

## Links to bb that remain

These bb addresses remain on purpose; when moving to a new bb release, do not
raise them again until the reason changes:

- the bb mobile application: the Mobile section is hidden, and `1ma settings
mobile-app` and the server's request to `latest.json` of the bb Android build
  fire only on a direct request, while 1ma has no application of its own;
- the bb changelog (`ReleaseNotesPanel`, `changelog-preview.ts`,
  `SOURCE_REPOSITORY_URL` in `release-notes.ts`): after patch 15 nobody calls
  this code, it loads and shows nothing;
- the bb sources as a base: the address `github.com/get-bb/bb` in the plugin
  template, in the SDK types hint and in the bb-guide help about plugin
  distribution (`git clone` of bb for reference), the `repository` fields in the
  `package.json` of the bb packages;
- the bb cloud services on `getbb.app` (connect, bb-account, marketplace,
  telemetry, the example `you.getbb.app` in mcp-gateway) and the "copy
  marketplace link" link to `getbb.app/marketplace/<id>`: these are the bb
  services themselves, not pages about the product (the rule in `AGENTS.md`);
- the hidden Community section and the `apps/web` and `apps/mobile`
  applications, which 1ma does not ship.

## Build

The build runs in GitHub Actions, file `.github/workflows/desktop.yml`: on every
push to `desktop/`, `brand/` and the brand assets, and also by hand. A separate
manual run of `.github/workflows/desktop-release.yml` with the build run number
publishes the finished build: it puts the installer into a pre-release without
building again.

The same run builds the 1ma server for Linux: the `bb-app` package from the same
tree (patches, assets, rename), checked by the `smoke:tarball` check with which
bb checks its own package before publishing it to npm. In the release this is
the file `1ma-server-<version>.tgz`: install it with `npm install <file>` into an
empty folder and run `node_modules/.bin/bb-app` on Node 24. The command is called `bb-app`, like the npm package, the data is in `~/.1ma`.

The build version is the next patch of the bb release with a run mark, as in bb
nightly builds: bb 0.49.0 in run 123 (attempt 1) gives `0.49.1-1ma.123.1`
(`scripts/version.mjs`, set by bb's own `scripts/bump-version.mjs`). It is newer
than the bb release it was built on and than all earlier 1ma builds, and older
than the next bb release, so the version checks in bb work as they are. The
release is called `desktop/v<version>`, and `desktop-release.yml`, after
publishing, rewrites in the `desktop-latest` release the files
`desktop-version.json` (the application reads it) and `server-version.json` (the
server reads it), only forward: it will not announce an old build over a new
one. A maintainer creates the `desktop-latest` release once:
`gh release create desktop-latest --prerelease`. Releases go one at a time, and
an already published release file is not replaced: a matching one is skipped, a
differing one or one without a checksum stops the release before the first
write. A file that GitHub did not finish uploading (state `starter` or `open`)
does not count as published: publication deletes it and uploads it again, and
such a feed in `desktop-latest` counts as lost, and the lower bound stays the
published tags. A file in a state that GitHub does not name stops the run before
the first write. Drafts of other releases do not count as published.

GitHub gives no transaction over several calls, so publication keeps three
rules. First: every group of writes relies on the picture read right before it.
The tag and the release under it are read again right before the first write to
an already existing release (deletion of a partly uploaded file or upload of the
missing ones), and the `desktop-latest` feeds with the bytes read by the file
addresses, and after them the list of published tags, before writing to the
feeds. Second: only the file that was evaluated is deleted. Before deletion its
address is read again, and the number, name, state and checksum must match; an
answer without the file stops the run. An upload never goes on top of a name: a
feed with other bytes is first deleted by its address, then the new one is
uploaded. If the file changed or disappeared in this time, or someone took the
name, the release is read again and the plan is made by the same rules, once per
release; a second change stops the run, and a repeated run reads everything
again. Third: what the feeds will announce is checked as a whole, in one read:
the release of the tag is the same release (with the same number) that the run
worked with, not a draft, a pre-release, and all the build files in it are fully
uploaded and match; the tag is on the build commit; there is no published release
newer than this build. The release is read this way after writing to the
pre-release, once more right before the first write to the feeds (and before the
first write after a new plan) and in the last read, where the feeds themselves
are added: each must lie there fully uploaded with the checksum of what this
build announces. Success is reported only after the last read without remarks. A
remark before writing to the feeds stops the run, and it says that the feeds are
untouched. A remark after it fails the run with a list: the feeds may already
announce this build, and a repeated run of this build will fix them if a file of
it is missing or not fully uploaded, and in other cases only a run of a newer
build will. Feeds that already hold the same content are not uploaded again; the
run writes "nothing uploaded" only if it did not itself delete or upload any
feed.

Several windows cannot be closed this way, so a maintainer does not edit
releases by hand while a run is in progress. The success line does not take into
account an edit made after the last GitHub answer. Between the repeated read of a
file and its deletion, the file can be renamed under the same number: deletion in
GitHub has no condition on name, state or checksum, and the renamed file will be
deleted. `gh release upload` finds the release by the tag on its own, so a
release created again under the same tag between the check and the upload can
receive files; the release number check will then leave the feeds untouched. The
number of a release that the run created itself is taken from the first read
after creation: the number check cannot tell apart a release created again before
this read, but its files and tag are checked as usual. Otherwise an edit causes a
stop or a new plan, but publication does not delete a file that it did not
evaluate and does not upload on top of a name. Between the deletion of an old
feed and the upload of a new one, its address answers 404: during this time a
client sees no update until the next check.

An already existing tag `desktop/v<version>` must point to the build commit, with
or without a release. An interrupted publication leaves a draft under this tag,
which was never public; it stops the run until it is deleted
(`gh release delete <tag> --yes --repo 1ma-ai/1ma`) and the run is started again.
A regular release under this tag also stops the run before the first write, until
a maintainer makes it a pre-release
(`gh release edit <tag> --prerelease --repo 1ma-ai/1ma`). The feeds are rewritten
only when the announcement has been checked as a whole (the third rule). Not
checked on GitHub: if the tag is moved after the last read, between it and the
creation of the release or the upload of the missing files, files stay in the
pre-release on another commit; the read after the write then stops the run before
the feeds and names that commit. `scripts/release.mjs` publishes; a trial run
(`dry_run`) takes the same path without writes: up to the place of the first
write it does the same reads in the same order and with the same checks. It
compares the files with those already in the release of the tag, reads the feeds
by their addresses, reads again by address every file that it would delete, and
checks the announcement as a whole in the same place as publication does. If
publication would first write to the pre-release (creation or additional upload),
a trial run cannot see the release after this write: it says so and does not check
the announcement before the feeds. It prints `SHA256SUMS`, which files it would
delete and replace, and the future `server-version.json` if the feeds had to be
rewritten, and if they already hold the same content, that they already point to
the build. Publication runs from the `main` branch: from another branch
`scripts/release.mjs` publishes nothing, and a trial run from it checks that
branch's copies of the workflow file and the script. Publication accepts only the
files of that attempt of the build run whose green result the first step checked:
the version in the files must end with `-1ma.<run>.<attempt>`. A trial run is a
check, not an approval of the bytes: publication repeats all checks itself. Rerun
a failed build whole (Re-run all jobs): every attempt has its own version number,
and the release will not publish a build where the application and the server
have different versions. If GitHub returned the files of an earlier attempt, the
release stops: rerun all build jobs again or start a new one.

For the bb plugin engine, version `0.49.1-1ma.*` looks like 0.49.1: a plugin
that needs bb not lower than 0.49.1 will also install on a build from 0.49.0. A
separate check of the plugin SDK version protects against an incompatible API.

If the installation of a server update failed (the heavy queue is busy for more
than five minutes, a network failure), the server no longer tries this version
automatically until the next build; you can install it by hand:
`bb updates app apply`. The download goes through Node's `fetch`: behind a proxy
you need `NODE_USE_ENV_PROXY=1`.

If the build commit changes files in `.github/workflows/`, GitHub does not let
the built-in token create a release on it (HTTP 403). Then a maintainer creates
the pre-release with their own token: a tag on the build commit
(`git push origin <commit>:refs/tags/desktop/v<version>`) and either
`gh release create <tag> --verify-tag --prerelease`, or right away a repeated run
of `desktop-release.yml`. The repeated run creates a pre-release on this tag or
uploads files into the created one and rewrites `desktop-latest`.

Prepare the tree locally:

```sh
node desktop/scripts/prepare.mjs --out /tmp/1ma-desktop
```

## Change a patch or add a new one

1. Prepare a tree without the rename:
   `node desktop/scripts/prepare.mjs --out /tmp/1ma-desktop --no-rebrand`.
   The `1ma-patches` branch in it points to the last patch of the series. Only
   the replaced icons lie on top of it, they are not committed and are not part
   of the patches: add only your own files to a commit (`git add <files>`, not
   `git add -A` and not `git commit -a`).
2. Work as in a normal bb repository, one commit per topic, the message starts
   with `1ma:`. To change an existing patch, assemble the series again from the
   tag: `git cherry-pick` the patches in order, the needed one with
   `--no-commit`, edit it and commit with its message (`git commit -C`).
3. Fix the bb tests that check the changed behaviour, in the same patch.
4. Export the series again (delete the old series files first):
   `git -c core.abbrev=7 format-patch --no-numbered --no-signature --zero-commit -o desktop/patches <tag>..HEAD`.
   Without numbers in the mail subject and with one hash length (git itself
   lengthens hashes in a tree with more objects), unchanged patches are exported
   byte for byte. A tree with the rename is not suitable for this: its last
   commit is the rename itself, and patches on top of it will not apply to bb.
5. Push: the build checks that the patches apply and builds the application.

## Move to a new bb release

A daily check notices a new bb release
(`.github/workflows/bb-release-watch.yml`). It creates a branch
`bb-trial/<tag>` in which only `upstream.json` is changed (the new tag and
commit, the previous commit in `seriesBase`), and runs on it the usual Desktop
(patches, rename inventory, build) and Desktop bb tests (bb tests with the
patches, without the rename), and in the issue it gives a link to these runs.
Publication accepts only builds from `main`, so a trial build is not released.
You can check the trial itself with a manual run of the check with `trial_tag`.
After the series is moved, delete the branch.

The move: update `tag` and `commit` in `upstream.json`, remove `seriesBase`. If a
patch does not apply, prepare a tree on the old tag, move the commits to the new
tag (`git rebase`), resolve the conflicts and export the series again.

What to check after the move, besides conflicts (the moves from 0.48.1 to
0.49.0, from 0.49.0 to 0.50.1 and from 0.50.1 to 0.51.0 went this way):

- new places with the data folder `.bb`, the identifier `dev.bb.desktop` and the
  bb update addresses: the patch applied, and bb added the same thing in a new
  file. The most reliable way is to compare the lines with `.bb` in the old and
  the new patched tree and look only at the new ones. This way the move of old
  Pi files from `~/.bb/pi-bridge-sessions` was found in 0.50.1: without a patch,
  1ma would pick up the files of a bb installed next to it;
- check a conflict resolved "as in bb" against why the patch existed: bb could
  rewrite the place so that the patch does not apply, but its reason remained;
- new built-in plugins
  (`apps/server/src/services/plugins/builtin-registry.ts`): a bb cloud service
  goes into `BB_CLOUD_PLUGIN_NAMES`, bb advertising is off by default;
- the inventory diff line by line: every new line must read correctly, and rule
  errors are fixed with entries in `rules.json`, not in the patches. A rule whose
  text bb removed or rewrote is named by the preparation itself, which stops:
  otherwise the decision written in the rule would silently stop working;
- the inventory diff of corners and shadows line by line: every new or changed
  place gets the step of its role by `design/README.md`; a wrong bb step is fixed
  in a patch, not in the inventory;
- the bb sign: the preparation stops by itself if a shipped file draws it or a
  picture differs from the inventory `rebrand/images.json`
  (`scripts/brand-marks.mjs`); open every new or changed picture, an icon with
  the bb sign gets a replacement in the asset map of `scripts/prepare.mjs`, a
  sign drawn in code gets a patch in the series; then the inventory is rewritten
  with the `--update-rebrand-lock` flag;
- new links to bb: the rename leaves the addresses `getbb.app` and
  `github.com/get-bb` as they are, so compare them in the old and the new patched
  tree and look only at the new ones. A link that leads a 1ma user to bb (this
  way the "Report a bug" button with the bb bug tracker appeared in 0.52.0; now
  patch 15 changes its address) is decided with a maintainer, and one that is
  left is written into "Links to bb that remain";
- new bb screens and elements: the inventory sees only corners and shadows, so a
  new place is reviewed by `docs/design-system.md` as a whole (shared components,
  tokens, order of actions); a visible change is shown to a maintainer as a
  mockup;
- bb experiments (`packages/domain/src/experiments.ts`): which disappeared or
  became permanent. The copies of bb built-in plugins in `plugins/` (their
  `UPSTREAM.md` names the tag) and the instructions with the command
  `bb settings experiment …` still refer to the former ones; a copy is moved to
  the new tag in a separate commit;
- the checks of bb itself (`git diff <old tag> <new tag> -- .github/workflows`):
  Desktop bb tests takes the list of tests from bb itself, and the other bb steps
  are repeated in `desktop.yml` and `desktop-tests.yml` by hand. A missed new
  step fails nothing, so every new bb step or job is either added or written into an issue with the reason why 1ma does not run it.

Importing data from bb into 1ma works only if the 1ma version is not lower than
the bb version from which the export was made, so 1ma must not fall behind the bb
that is used on the same machine.

## Moving from bb to 1ma on one machine

bb and 1ma keep the database and settings separately (`~/.bb` and `~/.1ma`), so
the move is a copy, and you can go back to bb.
`desktop/scripts/migrate-from-bb.mjs` does it with the standard bb commands:

1. bb is running. The command turns on the "Server move" experiment in bb (it
   only allows export and transfer) and writes a server export with the
   `bb server export` command:

   ```sh
   node desktop/scripts/migrate-from-bb.mjs export --out ~/1ma-migration/bb-server.tar
   ```

   The export contains secrets and is not encrypted: keep it to yourself and
   delete it when 1ma works.

2. Right after the export, stop bb completely (on a Mac, quit the application;
   on Linux, stop the service). Everything done in bb after the export will not
   get into 1ma: if bb wrote thread files later than the export, the import
   refuses (`--archive-is-current` if nothing important changed).
3. The command puts the export into `~/.1ma` with 1ma's own `bb server import`
   command and copies in addition what the export does not contain: the machine
   identity (`host-id`, `auth.json`), thread files, local plugins, plugin machine
   data and Pi conversations from bb before 0.50. bb did not keep them in the
   data folder but in `~/.bb/pi-bridge-sessions` (or in
   `BB_PI_BRIDGE_SESSION_DIR` if it is set), even with another data folder;
   `--pi-sessions <folder>` names another folder. The script puts them where Pi
   in 1ma keeps the conversations of this data folder
   (`plugins/provider-pi/bridge-data/sessions`) and does not replace a
   conversation that is already there; the plan before copying names the folder
   they were taken from:

   ```sh
   node desktop/scripts/migrate-from-bb.mjs import --archive ~/1ma-migration/bb-server.tar --cli <bb.js from 1ma>
   ```

   The script checks that the export was made by this same bb on this same
   machine, that bb and 1ma are not running and that no process holds files in
   their folders. It moves an occupied `~/.1ma` folder aside only with
   `--move-aside`; if the import failed, it puts it back and keeps what was
   written as `~/.1ma.failed-<time>`. `--dry-run` shows the plan without changes.

4. Start 1ma. At the first start it finishes the import and rewrites the plugin
   paths from `~/.bb` to `~/.1ma`. Check `bb plugin list`: a plugin installed
   from a thread's working folder inside `~/.bb` is looked for in `~/.1ma` after
   the import and will not load; install it again from its folder.

With the same machine identity, the threads stay on this computer, not on a
switched-off "copy" in the machine list.

Working folders are not copied, because the database stores their paths: git
worktrees, personal working folders and projects that bb cloned itself
(`~/.bb/checkouts`). 1ma works in them at the old place and, when archiving a
thread, removes its worktree there too. So `~/.bb` must not be deleted while 1ma
is used.

Your own folders that someone put into `~/.bb` (not bb) are neither copied nor
touched by the script. While their services run, it refuses; stop them normally
for the time of the import, and after that they work at the old place. If a
plugin finds such a folder through the data folder or was installed from it, a
link `~/.1ma/<folder>` → `~/.bb/<folder>` is needed before the first start of 1ma:
the import rewrites the plugin paths inside `~/.bb` to `~/.1ma`.

bb connect is off in the copy until you run `bb server allow-connect
--data-dir ~/.1ma`; do this only when bb is no longer started, otherwise the two
servers will take the tunnel from each other. The bb cloud plugins are off in 1ma
by default.

The 1ma version must be not lower than the bb version from which the export was
made. On a Mac the script runs without a separate Node:
`ELECTRON_RUN_AS_NODE=1 /Applications/1ma.app/Contents/MacOS/1ma migrate-from-bb.mjs ...`,
the 1ma CLI is at
`/Applications/1ma.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/dist/bb.js`.
Run a 1ma server on Linux of version 0.49.0 and older with
`--no-in-app-updates`: otherwise an update from the application installs bb from
npm instead of it. Starting with 0.49.1-1ma.* the server updates from 1ma
releases, and the flag is not needed.

To go back to bb: stop 1ma and start bb. Its database is as it was at the export,
and the working folders are shared and look as 1ma left them. bb automations can
catch up missed runs at start, and machines connected to bb connect to the server
that is running now.

Checked on Linux: export of bb 0.47.1, import into 1ma 0.49.0 from a CI build,
the project, the thread, its worktree and a plugin from the data folder are in
place, the machine is the same, and bb starts on its own data after this.

## bb tests that fail not because of 1ma

`Desktop bb tests` runs the bb tests without changes, with two exceptions listed
below. Sometimes a test of a bb release fails on GitHub runners and passes in the
CI of bb itself: the git there is different and the machines are faster. Such a
test is written into `known-test-failures.json` with a reason only if it also
fails in the baseline run without the rename (a manual run of
`desktop-tests.yml` with `rebrand=false`). A series with such a test passes, and
the test itself still runs and is visible in the log as a warning; any other
failure fails the series. The list records the bb tag for which it was checked:
after a move to a new release the series fails until every entry is reviewed
(usually bb has fixed the test by then, and the entry is removed) and the tag is
updated.

Besides tests, `Desktop bb tests` runs on the same tree the bb style and type
checks (`lint`, `lint:type-aware`, `typecheck` over all packages), like the
`static-checks` job in bb CI. In packages with the style check bb forbids
comments in code, so the reason for a patch is written into its commit message,
not as a comment next to the line.

Tests of bb parts that 1ma does not have are not run, neither in the normal run
nor in the baseline with `rebrand=false`: the bb cloud AI gateway
(`@bb/ai-gateway`) and the check of PR approval rules in the bb repository
(`packages/scripts/test/pr-approval-workflows.test.ts`). Both failed randomly: the
first depends on a minute boundary on the clock, the second does not finish in
time on a loaded runner. bb removed the bb cloud connection gateway
(`@bb/connect-next`) in 0.51.0, and its exception is lifted. The list with
reasons is in the step `Leave out the tests of bb parts 1ma does not ship` of the
`desktop-tests.yml` file; after a move to a new bb release the step fails if the
file moved, and the entry is reviewed.
