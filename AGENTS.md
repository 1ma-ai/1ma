# Rules for agents in this repository

This is a monorepo of 1ma plugins and of the way 1ma is made from
[bb](https://github.com/get-bb/bb). The bb core is not forked (ADR-0001). Read `docs/adr/`
before you change the architecture. How people contribute: [CONTRIBUTING.md](CONTRIBUTING.md).

This repository holds the open part of 1ma: what one person needs.

## Plugins

- One plugin is one folder `plugins/<id>/` with its own `package.json`, `tsconfig.json`,
  `README.md`, `PLUGIN_OVERVIEW.md`, and tests next to the code.
- A plugin depends only on npm packages, never on `workspace:`. bb installs a plugin from git
  with a plain `npm install --omit=dev --omit=optional --ignore-scripts` in its folder.
- A new plugin gets an id with the prefix `1ma-` (`bb-plugin-1ma-<name>`). Renaming changes
  the id and breaks installed copies.
- Use only the public `@get-bb/plugin-sdk`. Copy a built-in bb plugin, or a component from its
  registry, from the tree that `desktop/scripts/prepare.mjs` prepares (the bb tag with the 1ma
  patch series, before the rename), so that 1ma's design changes come with the copy. The copy
  keeps an `UPSTREAM.md` (or `REGISTRY.md`) with the commit, the last patch of the series and
  the date. Do not mix your own changes with an upstream sync in one commit.
- Everything a user sees (a plugin page, dialog, card, row, button) follows
  `docs/design-system.md`: corner and shadow steps by role, shared components from the 1ma
  registry, tokens instead of values. Build a screen only from what bb and 1ma already have.
- Secrets stay on the plugin's server side. Treat frontend parameters and stored values as
  untrusted input. Limit the output of CLI commands and agent tools.
- Release every service, schedule, listener and content script in dispose.

## Quality

- Fix causes, not symptoms. First the proven cause, then the change where the cause arises: a
  machine's setup is fixed in the setup; a missing ability becomes a normal feature of the
  right component, a plugin first, not a scheduled script, output parsing or a retry until it
  works. A temporary solution is called temporary, and what will replace it is
  written down in the plan or an issue.
- Keep it simple: do not build the safeguards of a large application before they are needed.
  What protects the user (the model does not see tokens) stays.
- A severe failure here, for scoring review findings: a plugin does not install or breaks the
  user's server, an agent loses access to its tasks, a secret reaches the model or a public
  repository.
- While you work, run the tests of what you changed. Once, on the finished version of the PR:
  `pnpm run check` (marketplace, brand, lint, format, typecheck, tests of plugins and scripts)
  and `pnpm run build`. After review fixes, run them again on the version that lands.
- Before queuing a full check, verify that `pnpm --version` works from the repository root.
  Keep long logs in the task's own storage and read the failing section and exit code.
- CI checks the whole pull request on each push. Group related edits before pushing and keep
  independent documentation changes separate from changes that trigger Desktop or Bots tests.
  A follow-up that changes only prose on a mixed branch still runs those suites.
- End-to-end tests with a live bb server (`bots-e2e`) run only in GitHub Actions.
- Write tests with `@get-bb/plugin-sdk/testing` and test plausible failures, not the plumbing.
  A test counts once it has been seen failing.
- Every test run gets its own temporary folder and deletes it at the end
  (`scripts/lib/test-temp-dir.mjs`: `test.globalSetup` in the plugin's `vitest.config.ts`, a
  wrapper for `node --test`). Connect a new test command the same way, or
  `scripts/lib/test-temp-dir.test.mjs` stops it.
- No comments that retell the code. Types at the boundaries; `unknown` and `as` only where
  there is no other way.
- The interface (settings, labels, app buttons) is in English. What an agent or a plugin writes
  to a person in a conversation (answers, question cards, notifications) is in that person's
  language: the agent or plugin tells it from how the person writes, without a setting. Keep
  new strings in one place in the plugin. Identifiers, commits and documents are in English;
  translations of the main page are in `docs/readme/`.

## Waiting for tools

- For a long check, keep the tool session and wait for its completion. In a shell that
  starts its own background command, save `pid=$!` immediately and use `wait "$pid"` in
  that same shell. Report the exit status. Polling a log with `sleep` can miss a silent
  failure or pick up the result of an earlier command.
- For a pull request, read its head and checks together with
  `gh pr view "$pr" --json headRefOid,isDraft,mergeStateStatus,statusCheckRollup`.
  If the service sends completion events, use them. Otherwise, to follow a known
  run, use `gh run watch "$run" --compact --exit-status`.
  A result job can appear late. Before declaring success, verify the expected head and
  every required check in `.github/main-protection.json`. A missing result is pending.
- For a history of runs, ask for all the metadata in one call, for example
  `gh run list --limit 20 --json databaseId,headSha,headBranch,createdAt,conclusion`.
  Fetch jobs and logs only for runs that need investigation. Include earlier attempts
  when investigating retries.

## Releases

- Tags are `<plugin-id>/vX.Y.Z`; `marketplace/marketplace.json` refers to ranges; `engines.bb`
  and `engines.bbPluginSdk` are honest.
- The bb version for development is pinned in the root `package.json`
  (`devDependencies.bb-app`). Updating bb is a separate commit with a CI run.
- `main` is protected: a merge needs the required checks, and workflow actions are pinned to a
  commit (`docs/runbooks/github-main-protection.md`). Contributors leave the merge to the
  project.

## Plugin build boundaries

- The frontend (`app.tsx` and everything it imports) takes from the SDK only
  `@get-bb/plugin-sdk/app` and types (`import type`). The root `@get-bb/plugin-sdk` is not
  bundled into the app: on an install from git bb leaves out dev dependencies, and the build
  fails. Describe the RPC contract shared with the frontend as a literal with
  `satisfies Record<string, PluginRpcMethodContract>`.
- `pnpm run check:git-install` repeats bb's install from git for every plugin. It is required
  before a release tag.

## Brand

- In all our code and texts the product is called 1ma (ADR-0003). The word bb stays only where
  bb itself is meant, as the base, its CLI or its services.

## 1ma Desktop

- bb's code is not copied into the repository: only `desktop/upstream.json`, the patch series
  `desktop/patches/` and replaced assets (ADR-0004). The one exception is `desktop/registry/r/`,
  the component registry for plugins, written only by the tree preparation with
  `--update-registry-lock`.
- Make changes in the tree prepared by `desktop/scripts/prepare.mjs` and export them with
  `git format-patch`. Do not edit patches by hand.
- Every patch keeps bb's tests green. Tests of changed behaviour change in the same patch; they
  are not turned off.
- New bb releases must fit 1ma without extra work, so the series is minimal. Do not leave a bb
  bug that affects 1ma, least of all a recurring one: propose the fix. A new or changed patch
  needs a maintainer's agreement and a reason: it fixes a bug, or clearly improves bb for 1ma.
  Whatever a plugin or a setting can do is done that way, and a problem of one machine is solved
  on that machine.
- bb itself is built only in GitHub Actions.
- In visible strings bb becomes 1ma through the rules in `desktop/rebrand/rules.json` while the
  tree is prepared (ADR-0005), not through string edits in patches.
- Do not edit `desktop/rebrand/inventory.json` by hand: the tree preparation writes it with
  `--update-rebrand-lock`. Read its diff line by line.
- bb's tests follow renamed sources by themselves. Correct a single test only with a
  `testReplace` or `testKeep` entry that gives the reason.
- The terminal command is `1ma`, and so are the texts about it. bb's cloud services, protocol
  labels, identifiers (`BB_*`, `@bb/…`, plugin ids `bb-plugin-*`), the npm package `bb-app` and
  the `.bb/` folder in projects are not renamed.
