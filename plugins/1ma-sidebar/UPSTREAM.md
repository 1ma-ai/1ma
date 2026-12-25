# Source

A copy of the built-in plugin `plugins/thread-list` of the bb repository
(https://github.com/get-bb/bb, MIT, Copyright (c) 2026 Michael Yong), tag
`desktop-v0.52.0`, commit `d7a3c5d715c00f32decdbaf309e9b74e1ae89de7`
(«Prepare bb-app 0.52.0 (#9294)»), ported
16.12.2026 (first copy: `desktop-v0.49.0`, 14.11.2026).

Since 11.12.2026 the copy is taken not from the clean tag but from a tree
prepared by 1ma (`desktop/scripts/prepare.mjs`): the same tag with the series of
1ma patches `desktop/patches/`, before the renaming of bb to 1ma. This way the
1ma design patches (rounding and shadows by role, patch `0029`) arrive with the
copy instead of being repeated in it a second time. The current copy matches the
series up to patch `0050` inclusive.

The copy was made by the bb procedure for copyable built-in plugins
(`docs/forkable-plugins.md`, `scripts/lib/plugin-fork.mjs` of the same
commit) with the command

```sh
node scripts/fork-bb-plugin.mjs --bb <prepared tree> --plugin thread-list --out <empty directory>
```

It copies the plugin directory, puts next to it the bb registry components that
it imports (`components/`, `lib/`, `hooks/`), points `@/*` to `./*` and
replaces bb workspace packages with npm packages.

The 1ma patches are in separate commits after the copy commit. Our own code is
in the `1ma/` directory; in the bb files there are only connection points.

## Updating to a new bb release or a new patch series

1. Take a copy with the same command from the new prepared tree (a new tag or a
   new patch series) into an empty directory.
2. Replace the bb files in this directory with it in one "upstream port" commit,
   without touching `1ma/` or this file.
3. In a separate commit, bring back the 1ma connection points with a three-way
   merge of each bb file: the base is a copy of the previous prepared tree made
   by the same command, our side is the file before step 2, their side is the
   new copy (`git merge-file <ours> <base> <new>`). The list of points in
   `1ma/README.md` is there to check the result and resolve conflicts, not to
   port the patches by it. Run the copy's tests and our own.
