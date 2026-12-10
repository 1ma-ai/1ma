Switches 1ma between saved servers.

On a computer, the server buttons sit in the top bar right after the
"collapse task list" button, above the open list. When the list is collapsed
or too narrow, 1ma shows the task's name in that spot, so the switcher hides
meanwhile. It also hides when the history buttons or the sidebar header's
controls take up the same row.

On an iPhone, an icon at the bottom of the sidebar opens the list of servers
above the row of buttons; a check mark shows the current one. In an ordinary
browser tab there is nothing to switch to, and the plugin shows nothing.

Tapping another server highlights it at once, and the app moves to it; there
are no connection messages. If the move fails, the highlight goes back.

The `experimental_useServers` hook provides the list of connections and the
switch command. The plugin neither stores nor sends server addresses.
