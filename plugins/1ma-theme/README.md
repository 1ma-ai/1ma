# 1ma Theme

The 1ma theme for bb: `themes/1ma.css` sets the palette anchors, accent, text
levels, semantic colors, fonts and terminal palette for light and dark modes.
The base is the default bb theme (see `UPSTREAM.md`); the 1ma differences are
marked "1ma:" in the file: text colors modelled on t3code (MIT), assistant
replies at 90% of the text color. Background, surfaces and borders stay as in
bb: only the text colors change, the `--ink` and `--canvas` anchors are not
touched. Fonts, text sizes and weights are as in bb, the theme does not set
them. Rounding and shadows (the Desktop patch "design tokens") and the colors of
task status icons (the Desktop patch "status tokens") are not in the theme but
in the bb base: they are the same with any palette.

Element rules are set only on bb data attributes
(`data-markdown-preview`), not on Tailwind classes.
The end-to-end test `e2e/bots` (description "1ma theme typography") checks what
the theme promises: on a real server, on a computer and a phone, it measures
colors and compares every text size and weight with the bb palette.

## Turn on

```sh
bb plugin install ./plugins/1ma-theme     # from the repository root, or through the 1ma marketplace
bb theme set plugin:1ma-theme:1ma
```

Or Settings → Appearance → the "1ma" palette.

## Development

```sh
pnpm --filter bb-plugin-1ma-theme run test       # token completeness, text roles
pnpm --filter bb-plugin-1ma-theme run build      # bb plugin build
bb plugin reload 1ma-theme                        # after CSS changes
```
