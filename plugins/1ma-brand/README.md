# 1ma Brand

The plugin replaces the bb brand with 1ma inside the window: title, favicon, the
app icon in the PWA manifest and apple-touch-icon, logo. The decision and its
limits are described in `docs/adr/0003-branding-as-plugin.md`.

## Files

- `brand.ts`: brand constants, the DOM features of bb that the plugin relies on,
  and pure functions (title, logo recognition, manifest).
- `rebrand.ts`: the content script: observers and replacements in the document.
- `server.ts`: HTTP routes with the assets and the manifest.
- `assets/`: the figure as a vector, the "1ma" logo, favicon, app icons.
  `scripts/brand/make-icons.py` builds all files from the originals in
  `brand/source/`; do not edit them by hand (see `brand/README.md`).

## Development

```sh
pnpm --filter bb-plugin-1ma-brand run test
pnpm --filter bb-plugin-1ma-brand run build
bb plugin install ./plugins/1ma-brand
```

## History

0.3.1 (01.11.2026): the window title is watched only in `<head>`, not on the
whole page, where every token of the agent's reply ran a check.
