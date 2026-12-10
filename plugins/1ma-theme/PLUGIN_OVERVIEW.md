1ma's theme for bb.

## What it does

- The "1ma" palette in Settings → Appearance and in `bb theme list`
  (id `plugin:1ma-theme:1ma`): light and dark modes, fonts, terminal colours.

## How it works

The plugin has no interface and no server logic: the `bb.themes` manifest
points to `themes/1ma.css`, and bb loads it as the last style, on top of its
own tokens. What each token means is described in bb's theme reference
(`bb theme` and the `bb-cli` skill, references/theming.md).
