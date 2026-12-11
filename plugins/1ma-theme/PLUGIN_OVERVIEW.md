1ma's theme for bb.

## What it does

- The "1ma" palette in Settings → Appearance and in `1ma theme list`
  (id `plugin:1ma-theme:1ma`): light and dark modes, fonts, terminal colours.
- Task status glyphs in colour everywhere bb draws them: working blue,
  waiting for you amber, an unread reply a green dot.
- The composer box: 16px corners and a lighter shadow.

## How it works

The plugin has no interface and no server logic: the `bb.themes` manifest
points to `themes/1ma.css`, and bb loads it as the last style, on top of its
own tokens. What each token means is described in bb's theme reference
(`1ma theme` and the `1ma-cli` skill, references/theming.md).
