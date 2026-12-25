# ADR-0002. Repository structure and tools

Status: accepted 2026-10-30

## Context

In the first stages 1ma = bb plugins (ADR-0001). bb installs plugins from git
with a plain `npm install --omit=dev --ignore-scripts` inside the plugin
directory, and `.bb/plugins.json` describes a collection of plugins in one
repository. The bb marketplace = one `marketplace.json` with git sources and
version ranges over prefixed tags.

## Decision

- One public repository `1ma-ai/1ma` (MIT): `plugins/<id>/` per plugin,
  `.bb/plugins.json` as the index, `marketplace/marketplace.json` as the
  storefront, `docs/`, `scripts/` for service tasks.
- Each plugin is self-contained: its own `package.json`, dependencies only from
  npm (no `workspace:`), its own `tsconfig.json` based on `tsconfig.base.json`,
  its own tests on `@get-bb/plugin-sdk/testing`, its own `README.md`.
- Development through a pnpm workspace (Node 24, corepack). Shared dev tools in
  the root: TypeScript, vitest, oxlint, oxfmt. Plugins are built only with
  `bb plugin build` (as bb requires), in CI through a pinned `bb-app` version.
- Releases: git tags `<plugin-id>/vX.Y.Z`; `marketplace.json` refers to ranges,
  bb picks a compatible version itself.
- Plugins copied from built-in bb plugins keep an `UPSTREAM.md` with the bb
  commit and date; a script in `scripts/` shows the drift from upstream.
- The bb version that development targets is pinned in the root `package.json`
  (`devDependencies.bb-app`) and in the `engines.bb` of the plugins.

## Consequences

- Any plugin installs into another person's bb with one command,
  `bb plugin install`.
- Renaming a plugin changes its id and breaks installed copies, so ids are
  fixed in advance: new plugins get the `1ma-` prefix
  (`bb-plugin-1ma-theme` → id `1ma-theme`); two existing plugins keep their old
  ids for now, so that installed copies are not lost.

## Addendum 2026-10-31

- The version range in the marketplace is set by the major version only (`^0`
  now, `^1` after 1.0). bb remembers the range chosen at install time, so a
  narrow `^0.1.0` would cut installed copies off from release 0.2.0 forever.
  `scripts/check-marketplace.mjs` enforces the rule.
- A Linux server with a limit on heavy jobs gets plugins not from git but by path from a separate release worktree on
  `origin/main`: `node scripts/release-linux.mjs`. This way dependencies are
  installed inside the limit, not by bb server processes outside it, and the
  rollout does not depend on the server's connection to GitHub. A
  Mac and future users install plugins from the marketplace.
  One server can have several such rollouts, each with its own worktree
  (`ONEMA_RELEASE_SOURCE`, `ONEMA_REPO`, `ONEMA_RELEASE_WORKTREE`). A rollout
  does not touch a plugin from another directory until it is named in `--add`,
  and it does not roll out a commit that lacks a plugin that still runs from
  its worktree.
