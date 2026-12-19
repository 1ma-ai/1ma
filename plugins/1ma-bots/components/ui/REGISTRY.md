# Components from bb's registry

`components/ui`, `lib` and `hooks` are bb's plugin registry items, copied
unchanged from `packages/plugin-registry/r/*.json` of the tree prepared by
1ma (`desktop/scripts/prepare.mjs`, before the rebrand): the tag
`desktop-v0.52.0` (commit `d7a3c5d715c00f32decdbaf309e9b74e1ae89de7`) of
https://github.com/get-bb/bb (MIT, Copyright (c) bb contributors), the bb
release pinned in the root `package.json`, with 1ma's patch series
`desktop/patches/` applied, through `0045`; refreshed 19.12.2026. 1ma's design
patches reach the copy this way instead of being repeated here. Items:
button, input, textarea, label, empty-state, dropdown-menu,
confirm-delete-dialog, question-form, resource-list, resource-pagination,
delayed-loading, switch, option-display, checkbox and their registry
dependencies.
Refresh them from the prepared tree of the pinned bb release and the current
patch series; do not edit them here. `desktop/scripts/registry.test.mjs`
fails while a copy differs from `desktop/registry/r`.
