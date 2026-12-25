# Renaming bb to 1ma

The decision and the reasons: `docs/adr/0005-desktop-rebrand-at-build-time.md`.

## What is here

- `rules.json`: the rules. What we change to (`replacement`), which folders we
  process and which we leave for later stages (`exclude`, `excludeSegments`),
  words of the bb cloud services, words that mark a command, manual decisions
  for texts (`keep` keeps bb, `replace` replaces the text, `product` renames
  every bb inside the text; all act as substrings), targeted test edits
  `testReplace` and `testKeep`, files that bb generates from renamed sources
  (`derived`: tree preparation runs their generator again), which Markdown
  files are renamed (`markdown`), which npm package runners keep bb
  (`packageRunners`), which words next to a single `` `bb` `` mean the
  executable file (`bareCommand`) and which names change as a whole
  (`renames`: skills and the Claude skills plugin). Every entry has a reason.
- A manual decision can be limited to one file (`file`) and to a whole line
  (`exact`: the literal after trimming spaces equals the text). `${…}` in a
  text means the substituted value of a template. An entry with `file` fails if
  the file does not exist or the text is no longer in it: review the entry
  after a bb update.
- An entry without `file` is checked against all of bb: tree preparation fails
  if it never fired. In a source file, `keep` fires when its text occurs there.
  In a test, it fires only when without it a test line or the check of a
  negative assertion would be decided differently. A `keep` that matches only a
  test where bb stays anyway (for example, as a command) is reported as
  redundant.
- `inventory.json`: an inventory of the processed lines that contain the
  product name and the words `thread` and `threads`. The result is recorded for
  every line (`["before"]` means unchanged, `["before", "after"]` means
  changed). The file is generated. Do not edit it by hand.
- `images.json`: an inventory of the shipped pictures (path and SHA-256 after
  the icon replacement). A new, changed or missing picture stops the
  preparation until someone opens it and rewrites the inventory with the same
  `--update-rebrand-lock` flag. The file is generated. Do not edit it by hand.

## The name of a task

In the interface, the help and the instructions to agents, one conversation is
called a `task`. Tree preparation changes `thread` and `threads` in text and
respects letter case. Command examples use `1ma task`. Names in the SDK, JSON
fields, API paths and `@thread:…` links keep their meaning. Error texts that a
client parses literally are pinned by a `keep` rule with a reason. The
inventory and the check of changes on a bb update are shared by both renames.

## How one occurrence of bb is decided

A template line is decided as a whole: the `${…}` substitutions are replaced by
a placeholder.

1. Inside code in backticks (and in a line of a Markdown code block), bb is
   decided by the code itself: a command (`` `bb thread list` ``, code that
   starts with bb and an argument, including a cloud service with a subcommand
   `` `bb connect servers` ``, `` `bb` `` before the word command or CLI)
   becomes 1ma, the rest stays (`` `bb.server` ``, `` `(bb) =>` ``,
   `` `[bb message from thread:…]` ``). A single `` `bb` `` is the plugin API
   object or the executable file; the words around it make it a file
   (`bareCommand`: "cannot find `` `bb` ``", "`` `bb` `` executable", "is not on
   PATH"). Code in backticks can continue on the next line of a paragraph.
2. An identifier or code stays: `[bb ...]`, `bb/...`, `bb:name`, `bb.field`,
   `"bb"` in quotes, `f(bb, ...)`, `(bb) =>`, `bb(`, `bb[`, an operator after
   bb (`bb === null`, `bb = x`, `bb && y`), `const`/`return`/`typeof`/`await`
   before bb, a flag value (`-Namespace Bb`), the mixed case `Bb`.
3. A bb cloud service: if account, connect, cloud or ai follows, bb stays until
   stage 2. A CLI subcommand for it in code (`` `bb account login` ``) is a
   command, rule 1.
4. If `usage:` or `command` stands before bb, or `CLI` or `command` follows bb,
   it is the terminal command. Since stage 3 it is 1ma, including the
   capitalised "BB CLI". But after `npx`, `pnpm exec` and other npm package
   runners (`npx --package bb-app bb …`), bb is a file of the bb-app package
   from npm and stays: there is no 1ma package in npm.
5. If a bb terminal command follows bb, and after it comes its subcommand, a
   flag, a `<parameter>` or variants separated by `|`, or if run, use, with, via
   and similar words stand before bb, or it is a quick start line, then it is a
   command and becomes 1ma. But "the bb server" and "a bb thread" with an
   article in front mean the product.
6. Otherwise it is the product name: bb, BB, bb's become 1ma, 1ma's
   ("requires bb >=0.38" too: this is the version of the application itself).

Since stage 3 the command is called 1ma, and the texts about it (CLI, the
introduction and chapters of bb guide, the plugin API documentation, templates,
skills) are renamed together with it. The install scripts for remote machines
(`apps/server/src/assets/`) and the bb cloud plugins (stage 2) stay bb.
Markdown is renamed in `PLUGIN_OVERVIEW.md`, in skills with their
`references/`, and in the chapters and system messages of
`packages/templates/src/templates/`, from which bb generates templates during
the build.

The names in `renames` (the skills `bb-cli`, `bb-plugin-authoring`,
`bb-theme-authoring` and the Claude skills plugin `bb-global-skills`) change
everywhere the name stands as a whole: a line equal to the name, a part of a
path (`skills/bb-plugin-authoring/references`), `bb-global-skills:bb-cli`, a
mention in text, in all JSON including `package.json`, and in tests.
`bb-cli-reexec` or `bb-global-skills-v1` are other names and do not change.
Tree preparation moves the skill folders from `directories` last, and the paths
to them in build files outside the package folders (`renameFiles`:
`turbo.json`, `.gitignore`) follow the move.

If a plugin name in a manifest (`bb.name`) changes, every line that is equal to
the old name as a whole gets the same new name, also in code that the rename
does not otherwise touch, in JSON and in tests. Such lines are references to the
plugin (the table of first plugins in the Plugin Guide, the "Used by" lists).
They must match the manifest.

A line that consists of the single word bb changes only if it is a visible
label: `title`, `label`, `alt`, `aria-label`, `placeholder`, `description`.

The rule "bb and a substitution at the start of a line is a command" is
sometimes wrong: in the release notes `` `bb ${version} changelog` `` is the
product and its version. A `product` entry for its file decides such places.

The rules do not rewrite tests. Tests follow the sources through an index:

- a test sees only the sources of its own package and of the packages it
  depends on (by the workspace `package.json`). A copy of the same phrase in
  the mobile app or in the CLI does not disturb a desktop test, and the other
  way round;
- a test line and a source line are aligned on the shared bb. The whole shared
  piece must match, at least 8 characters and two words without the spaces at
  the edges. So a test can repeat a source line, quote a part of it or cut it at
  a substituted value (`Updating bb to 1.2.0` from
  `` `Updating bb to ${version}` ``). If neither line contains the other and
  they only meet at the edges, three words are needed: "using bb" at the start
  of test data is not linked to the end of someone else's phrase "start using
  bb";
- a source template is also compared as a whole: the parts around the
  substitutions must be found in the test in order (`Remove "github" from bb`
  from `` `Remove "${id}" from bb and delete…` ``);
- letter case does not matter: a component can capitalise a letter in a phrase
  that the test passed in lower case;
- a regular expression is compared by each alternative separately: in
  `/Copy the command|Relaunch bb|Download/` the variant `Relaunch bb` follows
  the source "Relaunch bb to finish updating";
- if the same phrase changes in one place and stays in another, the longest
  match decides. On a tie, phrases of three or more words follow the sources of
  the same kind as the package of the test (renamed or kept). Then the source
  that the test repeats in full wins (the label "bb update" next to the command
  line "bb updates app apply …", in which the same characters are only the
  start). Otherwise bb stays;
- a bb that by the rules is code, an identifier, a file of an npm package or a
  cloud service in the test itself never changes (`window.bb`). A command in a
  test follows the source, like any phrase;
- everything that the rename does not touch (install scripts, documents,
  postponed folders) counts as the remaining bb: a test that reads the output of
  such a script does not change;
- one-word lines such as `"bb"` do not spread: in tests they are data (a project
  name, a provider filter, `window.bb`);
- `replace` substitutions follow the sources of their own package, also in
  URL-encoded form (`BB%20Official`);
- what the index cannot link is fixed by lists with a reason: `testReplace`
  (short patterns such as `/^BB/u`, numbers that count the length of a renamed
  line) and `testKeep` (a phrase where bb is test data, for example a project
  named bb). An entry fails if the line disappeared from the test, even if no bb
  is left in the file. `find` and `replace` in `testReplace` are taken
  literally: `$&`, `$$` and other `$` signs are written as they are; an empty
  `find` is not accepted.
- negative assertions (`not.toContain`, `expect.not…`, a `queryBy…` search) are
  checked more strictly: if a relaxed comparison (two words at the edge; a
  renamed label that the test repeats in full goes before the kind of the test
  package; on a tie the renamed source wins) would link a line with a renamed
  phrase, and the normal one would keep bb, tree preparation fails and lists
  such places. Otherwise a test for the absence of old text would pass and check
  nothing. Every place is decided by a `testReplace` or `testKeep` entry with a
  reason. The check runs on the text that remains after all edits, including
  `testReplace`, and compares the values of lines, not their spelling: a rule
  that only writes the same value differently (`\x62b` instead of `bb`), or
  removes bb and puts it back, does not decide the place. A `keep` rule counts
  as fired only if this check needs it on the final text.

## When the build fails on the inventory

This means that the lines changed in a new bb release. Prepare a tree with the
inventory write and look at the diff:

```sh
node desktop/scripts/prepare.mjs --out /tmp/1ma-desktop --update-rebrand-lock
git diff desktop/rebrand/inventory.json desktop/rebrand/images.json
```

Check the result for every new or changed line. If a rule was wrong, fix
`rules.json` (with a general rule or with an exception with a reason), repeat
the command and commit the rules together with the inventory. Tests of the
rules: `pnpm --filter 1ma-desktop-tooling run test`.

## Checks

- `desktop/scripts/rebrand.test.mjs`: the rules on real bb lines.
- The `Desktop` build keeps the diff of the rename (the `rebrand-diff`
  artifact).
- `Desktop bb tests` runs the bb tests in series, as bb CI does, on a tree with
  the rename, all packages to the end (`--continue`), so that one run shows all
  failures. A manual run with `rebrand=false` gives a baseline for comparison.
