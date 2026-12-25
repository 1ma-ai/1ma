# ADR-0005. Renaming bb to 1ma at build time, by rules and with an inventory

Status: accepted 2026-11-01

## Context

bb is to be replaced with 1ma in everything a person sees, carefully and with
future bb updates in mind. In the bb release that 1ma Desktop is built from
(ADR-0004), the word bb appears in thousands of lines: interface labels, error
messages, descriptions of plugins and skills. But the same word also means
other things:

- the terminal command `bb` and its subcommands (`bb thread list`);
- the bb cloud services: the getbb.app account, bb connect, bb cloud AI;
- identifiers: `@bb/...` packages, the `bb.server` manifest fields, `.bb`
  paths, `bb:...` keys, service markers `[bb message from thread:...]` that the
  code parses with regular expressions, and even variable names in code
  embedded in strings (`(async (bb) => ...)`).

Blind replacement breaks the application, and manual editing of thousands of
lines conflicts with every bb release.

## Decision

- `desktop/scripts/rebrand.mjs` does the renaming while the tree is prepared
  (`desktop/scripts/prepare.mjs`), after the patches and asset replacement. bb
  code is still not copied into the repository.
- The script parses the sources with the TypeScript parser and changes only the
  contents of strings, templates and JSX text; it does not touch code, imports
  or object keys. Besides the sources it processes `PLUGIN_OVERVIEW.md` and the
  `bb.name`/`bb.description` fields of plugin manifests.
- Stage 1 covers what a person sees in the application: the interface, the
  desktop shell, server messages and built-in plugins. Texts for developers and
  agents that describe the `bb` command (CLI, the bb guide manual, plugin API
  documentation, plugin templates, skills) were renamed together with the
  command itself at stage 3 (30.11.2026). The install scripts for remote
  machines and the bb cloud plugins (account, cloud AI, connect; stage 2
  replaces them) are still listed in the `exclude` rules and are not changed at
  all.
- The decision is made for each occurrence of the word bb separately, by the
  rules in `desktop/rebrand/rules.json`: the product name becomes 1ma, while
  terminal commands, bb cloud services, code in backticks, code inside strings
  (operators and keywords next to bb, calls, version ranges) and identifiers
  stay. The script takes the dictionary of commands and subcommands from the bb
  sources themselves (`.command(...)` and `defineCli`), so new bb commands are
  taken into account automatically.
- `keep` exceptions and `replace` substitutions in the rules apply as substrings
  in any text and are recorded with a reason. The bb team writes the built-in
  plugins, so their label "BB Official" becomes the neutral "Built-in", not
  "1ma Official"; the bb community registry stays "BB Community" until stage 2.
- A template string is decided as a whole, with `${…}` substitutions replaced by
  a placeholder; this way code backticks and commands with a substituted
  argument are recognized across the boundaries of template parts.
- The inventory `desktop/rebrand/inventory.json` records every line of shipped
  code where bb occurs, and its result. Tree preparation fails if the inventory
  differs from the checked one: every bb release goes through a review of the
  inventory changes. The inventory is generated
  (`prepare.mjs --update-rebrand-lock`) and is not edited by hand.
- The rules do not rewrite bb tests; the tests follow the sources through a
  string index. A test sees only the sources of its own package and of its
  dependencies in the workspace. A test string is aligned with a source string
  on the shared bb; the common piece must match completely (at least 8
  characters and two words, without leading or trailing spaces), and a source
  template is also compared as a whole, with any values in place of the
  substitutions. Case does not matter. On a conflict the longest match wins; on
  a tie, the source that the test repeats in full, not one that only starts the
  same way; then sources of the same kind as the test's package, otherwise bb
  stays. A bb that by the rules is a command, code, identifier or cloud service
  in the test itself is not changed. Everything the renaming does not touch
  (scripts, documents, skills, deferred directories) counts as remaining bb.
  Single-word strings such as `"bb"` are never propagated: in tests they are
  data. What the index cannot link is fixed with the `testReplace` and
  `testKeep` lists with a reason. Regular expressions are compared by
  alternatives. A negative assertion that the relaxed comparison would link to a
  renamed phrase stops tree preparation until there is an entry for it:
  otherwise it would pass while checking nothing, and CI would not notice.
- The first version rewrote tests by rules and broke them in 26 places, the
  second propagated single-word strings and broke even more; a baseline without
  renaming showed that all these failures were caused by the renaming itself.
- The third version linked a test with any string of the tree by text. A full
  run of the bb tests showed that this is not enough: a short remaining phrase
  from the CLI ("bb server") blocked a long changed one, copies of phrases in
  the mobile application got in the way of the desktop, CLI tests were edited by
  interface phrases, and tests did not see values substituted into templates.
  Hence packages, alignment and whole-template comparison.
- Before stage 3, texts about the `bb` command in PATH were left by `keep`
  rules, and the bb guide introduction for agents and the skills did not change.
  At stage 3 an occurrence that the rules recognize as a command also becomes
  `1ma`, including in backticks and code blocks, if it is a command there, not
  code or an identifier. These stay bb: running the npm package (`npx … bb`,
  there is no `1ma` package in npm), the message marker `[bb message …` in old
  texts (a patch of the series changes the marker) and the cloud services.
  Tree preparation moves the `bb-*` skill folders (`renames` in the rules), and
  their names and the Claude skill prefix change everywhere a string equals the
  old name as a whole or as a path segment.
- A renamed plugin name changes in all strings that are equal to the old name as
  a whole, including deferred directories and JSON: these are references to the
  plugin, and the bb tests compare them with the manifests.
- Files that bb generates from the renamed sources and compares in tests (the
  component registry for plugins) are generated again by tree preparation
  (`derived` in the rules), otherwise the freshness check fails.
- Publishing a build (`desktop-release.yml`) requires a green run of the bb
  tests on the 1ma tree for the same commit.
- The renaming changes go into the prepared tree as a separate commit; CI saves
  its diff for review. The full set of bb tests, in the same batches as in bb
  CI, runs on the 1ma tree (`.github/workflows/desktop-tests.yml`).
- What a person sees in the application changes first. These are deferred to
  separate stages:
  - the name of the terminal command `bb`, the `bb-*` skill names and `bb/...`
    branches (stage 3, done on 30.11.2026: bb and 1ma on one computer must not
    have the same commands; the patch "the command is called 1ma" of the series
    changes the command file name, branches and the message marker, the rules
    change the texts; `bb` stays as a second name for a month);
  - the bb cloud services (stage 2: they are turned off in 1ma Desktop), links to getbb.app;
  - a translation of the interface (dropped later: the interface is in English).

## Consequences

- A bb update comes down to changing the tag: the rules apply to new strings by
  themselves, and the inventory shows what exactly changed.
- If bb adds a string that the rules understand wrongly, this is visible in the
  inventory diff before the build; it is fixed with a rule or an exception.
- The MIT license text with the bb author's name stays, the license requires it.
- Rejected: editing strings with patches (thousands of conflicts), regular
  expression replacement across all files (breaks code and protocols), waiting
  for a translation mechanism in bb (there is none and none is promised).
