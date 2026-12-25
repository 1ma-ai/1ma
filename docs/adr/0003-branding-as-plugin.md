# ADR-0003. The 1ma brand instead of bb: a plugin now, a native shell later

Status: accepted 2026-10-30

## Context

The 1ma brand must appear instead of bb everywhere: in the repository code and
in the interface. The bb core is not forked (ADR-0001). In bb the brand lives
in several places: the window title (`document.title`, on the home page it is
"bb"), the favicon (bb draws it itself on a canvas with a color and an unread
dot), the PWA manifest and apple-touch-icon, the logo in onboarding and in
settings, the name and icon of the native Electron app, strings such as "bb is
restarting".

## Decision

1. In our code everything is called 1ma: `1ma-*` plugins, interface texts with the name 1ma (at first in Russian; since
   30.11.2026 the interface is in English).
2. Inside the window the `1ma-brand` plugin replaces the brand through a
   trusted bb content script: window title, favicon (keeping the unread dot and
   the selected color), manifest and apple-touch-icon links, the bb logo in
   `<img>`. The plugin serves the assets (SVG mark, PNG icons, manifest) itself
   on its own HTTP routes without authentication, because the browser requests
   them without headers.
3. We deliberately leave these alone: the author avatar of official bb plugins
   (it is third-party attribution), the CLI name `bb`, the getbb.app domains
   and the names of the bb connect and bb cloud services.
4. The native app name and icon, onboarding texts and the other strings change
   at stage 5 (branded shell), where this is done in the sources, not on the
   fly.

## Consequences

- The content script relies on DOM features of bb (ids of the favicon links,
  the logo file name, the title format). Their list is recorded in `brand.ts`,
  tests check each point; a bb update may require fixes.
- For now bb Desktop on a Mac shows its own name in the menu and the dock;
  inside the window the user sees 1ma.

## Addendum 2026-10-31: icons

- The roles are separate: the favicon in the browser tab = the "1" mark (black
  and white variants), the app icon = the pixel figure
  (`brand/source/app-icon.png`).
- The plugin serves the figure where bb is installed as an app: the PWA
  manifest (`any` is a tile with margins on the macOS grid, `maskable` fills
  the whole square) and apple-touch-icon.
- The bb logo inside the window sits in square 12–24 px slots (onboarding, the
  Updates section, bb skills), so the "1" mark replaces it, not the wide word
  "1ma".
- We do not touch the bb logo in the author avatar of official bb plugins: it
  states authorship, not the product brand.
- A plugin cannot replace the Dock icon: bb Desktop takes it from its app
  bundle and changes it on the fly only in a dev build
  (`apps/desktop/src/main.ts`, `app.dock.setIcon` under the `devIcon`
  condition). The solution is stage 5, our own 1ma Desktop shell;
  `brand/app-icon-1024.png` and `brand/1ma.icns` are already built for it.
- `scripts/brand/make-icons.py` builds all derived assets from `brand/source/`;
  `pnpm run check:brand` in CI catches stale and extra files.

## Addendum 2026-10-31, evening: the figure everywhere, "1ma" is the logo

- The pixel figure is both the favicon in the browser tab and the app icon.
  "1ma" is the logo. The separate "1" mark is not used anywhere any more; its
  sources are in `brand/archive/`.
- The favicon is a full-area tile with the figure, with corners rounded at 17%
  of the side, like the previous favicon. There is no separate dark variant: a
  white figure on a black tile is readable on both a light and a dark tab bar.
- The figure is made of 31 squares, so the generator converts it into an exact
  vector `icon.svg`. It serves as the icon of 1ma plugins, the marketplace icon
  and the replacement for the bb logo in decorative 12–24 px slots.
- Where bb labels its logo with its own name (onboarding header, `alt="bb"`),
  the "1ma" logo with automatic width is used.
