# ADR-0001. bb as the core of 1ma; layering through plugins, not a fork

Status: accepted 2026-10-30; points 1, 3 and 4 were replaced by ADR-0004

## Context

1ma is being built as an "AI operating system for business". The user works
with bb (getbb.app, MIT) every day and wants 1ma to look and work like bb with
their own changes (fonts, composer, sidebar). The first goal was to replace bb
completely in that work (coding and other tasks).

Checked against the bb sources (main as of 30.10.2026, version 0.48.1):

- bb = server (SQLite, HTTP+WS) + host daemon (machines, environments, agent
  processes) + app (React 19, Vite) + desktop (Electron) + CLI + SDK. A
  pnpm/turbo monorepo, ~800k lines of TypeScript.
- Most of the visible interface is implemented as built-in plugins that are
  officially "forkable" (docs/forkable-plugins.md,
  scripts/forkable-plugins.json): composer, thread-list, navigation, memory,
  tasks, workflows, docs, side-chat, automations, all providers. A copy of such
  a plugin builds outside the monorepo using only the published
  `@get-bb/plugin-sdk` and registry components (`@/components/ui/*`). You select
  your own composer or your own thread list in Settings → Appearance.
- Fonts and palette are set by a CSS theme (`bb theme`, tokens `--font-sans`,
  `--font-mono`, `--font-terminal`) or by the `bb.themes` plugin manifest.
- Distribution: one `marketplace.json`; several plugins in one repository
  through `.bb/plugins.json`; releases by prefixed git tags
  (`composer/v1.2.0`).
- bb calls its "engines" (agents) providers, and they are plugins too:
  provider-claude-code, provider-codex, provider-pi, provider-acp (any agent
  over the ACP protocol).
- Not covered by plugins: the logo, the app name, onboarding, part of the
  shell. These need a fork of `apps/desktop` and of the `packages/bb-app`
  launcher (the "branded desktop" stage).

## Decision

1. We do not fork the bb core. In the first stages 1ma = unchanged `bb-app`
   from npm + a set of 1ma plugins + the 1ma marketplace + the 1ma theme.
2. We build everything new as bb plugins through the official extension points.
   Where we must change built-in behaviour (composer, sidebar), we take a copy
   of a forkable plugin by the bb procedure and maintain it as our own plugin
   with a recorded upstream commit (`UPSTREAM.md` in each fork).
3. We build the branded desktop (name, logo, installer, preinstalled plugins)
   as a separate stage: a thin fork of `apps/desktop` + `packages/bb-app` with
   a minimal diff and regular sync with upstream.
4. When an extension point is missing, we first try to get it into upstream bb
   (issue → PR) instead of working around it with hacks.
5. We pin the bb version and update it deliberately, with a run of the fork
   check.

## Consequences

- Pros: minimal maintenance cost, all bb improvements arrive for free, plugin
  development does not require a build of the bb monorepo, each part of 1ma is versioned separately.
- Cons: dependency on the pace and API stability of bb (many surfaces are still
  `experimental_`); branding and the shell come later; some ideas will need
  negotiation with upstream.
- Rejected: a LibreChat fork as the core, a hard fork of all of bb (merging is
  expensive, as earlier experience showed), our own server from scratch
  (contradicts the goal to "replace bb" as early as possible).

## Addendum

1ma Desktop and the 1ma server are built from a bb release with a short patch
series (ADR-0004). When an extension point is missing, it is added by a patch in
that series, not by a request to upstream bb.
