# Source of values

The tokens in `themes/1ma.css` are copied from
`apps/app/src/components/ui/theme.css` of the bb repository
(https://github.com/get-bb/bb), commit
`a1bf55b6a04c7948ae5ae0dcfcbdec27d2b507a2` of 2026-10-29 (bb 0.48.1). Compared
with bb 0.49.0 (`7b26cae79ec978fafd0a5db0e8517e94f12eb8f4`)
on 14.11.2026: the file did not change.
Compared with bb 0.51.0 (`2f766f523f448b2e2167a5cf8370448e1ab93406`) on
09.12.2026: the theme tokens did not change (bb changed only the sidebar rules).
Compared with bb 0.52.0 (`d7a3c5d715c00f32decdbaf309e9b74e1ae89de7`) on
16.12.2026: the tokens did not change, the animation rules were moved to a
shared file.

Since 10.12.2026 (theme 0.2.0) some values differ from bb on purpose: they are
marked "1ma:" in `themes/1ma.css` (text colors, element rules). The rest is
still a copy of bb. Since 11.12.2026 the radius is not set in the theme: the bb
base holds it together with the shadows (the Desktop patch "design tokens"), and
fonts, text sizes and weights are as in bb again.

Only the documented theme tokens are copied (anchors, accent, text levels,
semantic colors, fonts, terminal palette). bb derives the other tokens from the
anchors itself, so they are not recorded.

When updating bb: compare these tokens with the new version of the file and port
the changes in a separate commit, without mixing them with the 1ma patches.
Separately check the list of text roles that bb derives from `--ink`.
