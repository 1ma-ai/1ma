# Mac / Linux server switcher

On a computer you change the server with one click in the top bar, right after
the "collapse task list" button (as it was before 0.3.0). On an iPhone, with an
icon at the bottom of the sidebar that opens the server list.

## Development

```sh
pnpm install            # from the repository root
pnpm --filter 1ma-server-switcher run typecheck
pnpm --filter 1ma-server-switcher run build   # bb plugin build → dist/
```

The component gets the connections through the public SDK hook
`experimental_useServers`.

## History

Written for 1ma (October 2026) and moved into the monorepo without changes in
behaviour. Renamed to `1ma-server-switcher` during the rebranding on 30.10.2026.

0.2.1 (01.11.2026): two servers with the same short name ("Linux prod" and
"Linux staging") are shown with full names; the position is recalculated at most
once per frame, not on every page change; the list has a visible keyboard focus
ring; texts are collected in `strings.ts` without changing the wording.

0.3.0 (30.11.2026): server buttons at the bottom of the sidebar in 1ma Desktop
and on iPhone.

0.4.0 (01.12.2026): on a computer the switcher went back to its old place in the
top bar and hides while the task list is collapsed; on iPhone it became an icon
at the bottom of the sidebar; the connection label was removed. In an ordinary
browser tab the plugin shows nothing.

0.4.1 (02.12.2026): on a computer the switcher does not hide because of task
list rows scrolled under the top bar, and does not re-measure the whole list
while an agent writes a reply; a renamed server is checked for width at once.

0.4.2 (02.12.2026): the free space in the top bar is determined from the header
elements; scrolling the list and streaming a reply do not change the position of
the server buttons. In Desktop without a framed top bar (Linux, Windows) with
Rail navigation, the New thread button takes the top row of the sidebar, so the
switcher is not shown there, as in 0.4.0–0.4.1.

0.4.3 (02.12.2026): a conversation with an agent is called a task in the
interface and help.
