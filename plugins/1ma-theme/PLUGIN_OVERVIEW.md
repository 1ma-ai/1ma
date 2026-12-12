1ma's theme for bb.

## What it does

- The "1ma" palette in Settings → Appearance and in `1ma theme list`
  (id `plugin:1ma-theme:1ma`): light and dark modes, fonts, terminal colours.
- The `1ma-design-system` skill: the corner, shadow and text steps by role and
  where a plugin takes its components, for agents that build what users see.

## How it works

The plugin has no interface and no server logic: the `bb.themes` manifest
points to `themes/1ma.css`, and bb loads it as the last style, on top of its
own tokens. What each token means is described in bb's theme reference
(`1ma theme` and the `1ma-cli` skill, references/theming.md).
