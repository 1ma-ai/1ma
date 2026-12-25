# ADR-0004. 1ma Desktop is a patch series on top of bb releases

Status: accepted 2026-10-31

## Context

We build our own 1ma Desktop application now. The bb
Desktop application lives in the bb monorepo together with the server, the
daemon and the web part; its name, icons, update channel, data folder and
default settings are in a few files. bb releases the desktop app often, with
tags `desktop-vX.Y.Z`.

## Decision

- 1ma Desktop is built from an exact bb release (`desktop/upstream.json`) and a
  short series of patches `desktop/patches/` plus asset replacement. bb code is
  not copied into the 1ma repository, and no fork of the bb repository is
  created.
- The patches are small and each covers one topic; each keeps the bb tests
  green; changed tests are part of the same patch.
- The build, tests and smoke test of the packaged application run in GitHub
  Actions on GitHub machines (`.github/workflows/desktop.yml`), starting with
  macOS arm64 without signing.
- Releases are published in the releases of the `1ma-ai/1ma` repository with
  tags `desktop/v<bb version>-1ma.<build number>`; the application's update
  channel points there too.
- We do not change the server port (38886): during the transition the user does
  not run bb and 1ma at the same time. The data folder is separate (`~/.1ma`),
  so the data does not mix.
- The visible "bb" strings in the interface (there are thousands) are not
  edited by hand. A separate automatic transformation changes them at build
  time, with a check that finds the remaining mentions. This is the next step.

## Consequences

- You see exactly what was changed; moving to a new bb release means changing
  the tag and, on conflict, porting the commits of the series.
- The 1ma repository stays small. The build needs the network and GitHub
  machines; for a public repository this is free.
- Without an Apple signature the first launch goes through "Open Anyway", and
  updates on a Mac are installed by hand. After an Apple Developer ID is bought,
  patch 4 is removed.
- Rejected: a fork of the bb repository on GitHub (a fork of a public
  repository cannot be made private, the whole bb history comes along, the
  patches are spread over the history).
