# Protection of the main branch on GitHub

What GitHub requires of `main` is written in `.github/main-protection.json`, not
only in the repository settings: settings without a file are not visible in
review and silently drift away from the workflows.

## What the file sets

Below is what is written in the file. On GitHub it takes effect only after the
script has applied it (`--apply`, below), and the comparison without the flag
shows what is in effect now.

- Only what has passed the required checks gets into `main`. There are five:
  two `CI` jobs and one result job (`… result`) each for `Desktop`,
  `Desktop bb tests` and `Bots end-to-end`. The rule applies to an
  administrator too.
- The history of `main` cannot be rewritten (`push --force`) and the branch
  cannot be deleted.
- Actions in workflows are pinned by commit, not by tag: the author of an action
  can move a tag to other code. Both GitHub (`sha_pinning_required`) and the
  test `scripts/lib/workflows.test.mjs` check this.
- There are no required reviews: the repository has one participant, and nobody
  can approve that person's own request. Review follows the `AGENTS.md` rules,
  not the GitHub button.
- A pull request as such is not required: a direct push to `main` goes through
  if the commit already has all five green checks, that is, it was already
  checked in a request.
- The required checks are bound to the GitHub Actions app, but not to the
  contents of the workflows: a request that changes the workflow itself or its
  scripts is checked by the changed version. Such changes are looked at in
  review.
- A request that conflicts with `main` gets neither a run nor checks: GitHub
  cannot build the trial merge. The checks appear when the conflict is resolved.

## Why three workflows have changes and result jobs

`Desktop`, `Desktop bb tests` and `Bots end-to-end` are not needed by every
request. If they ran only on their own paths (`paths` on `pull_request`), on
other requests their checks would not appear at all, and a required check that
did not appear blocks the merge forever. So they run on every request: the
`changes` job checks in a few seconds whether the paths are touched
(`scripts/lib/changed-paths.mjs`), the other jobs are skipped if not, and
`result` always reports.

GitHub counts a skipped job as passed, so it is not GitHub that gives the
verdict but `scripts/lib/workflow-result.mjs`:

- the answer of `changes` must be literally `true` or `false`; any other (for
  example, after a typo in the output name) is a failure;
- paths touched: every job must pass. There is one exception, named in the
  workflow itself (`OFF_PULL_REQUESTS`): jobs that the workflow does not run on
  requests (the `linux-server` and `macos` builds of `Desktop`);
- paths not touched: every job must be skipped.

What counts as "touched paths": the result of the trial merge of the request
with its base is compared (`HEAD^1..HEAD`), not the request branch with its
fork point, as GitHub's own `paths` filter does. If the base and the request
independently made the same change, it is not a change for the merge, and the
jobs do not run.

The path list of each workflow also includes what it uses to decide whether to
run: its own file, both scripts, `.nvmrc` if the workflow takes the Node version
from it. A workflow that installs pnpm dependencies in the repository root also
asks about what the installation reads: `package.json` (the pnpm version comes
from it too), `pnpm-workspace.yaml`, `pnpm-lock.yaml`, and `.npmrc` and
`.pnpmfile.*` if they appear. Runs on `main` are still limited by `paths` on
`push`: releases depend on them. The path list of `push` and the list in the
`changes` job must match, and every path of the `Desktop` build is also in
`Desktop bb tests`: a release requires a bb test run for the same commit. The
tests in `scripts/lib/workflows.test.mjs` enforce all of this.

The same tests do not let a job pass when its work did not pass or was not done:
workflows with a required check have no `continue-on-error`, work does not go to
another workflow (`uses:` on a job), and only the steps listed in the test with
a reason (diagnostics after a failure and steps of separate shards) have an `if`
condition. The required job of a workflow without `changes` depends on nothing
(`needs`): otherwise it is skipped together with the job it depends on, and
GitHub counts a skipped job as passed. The steps that are the work of the check
(tests, bb checks, smoke tests) are listed in the test together with the command
that each must run. The step `Run the end-to-end tests` of Bots consists of a
single `node --test` call with the given arguments. For the other steps the test
searches for the commands in the text. Whether the shell reaches the command
(`if false; then …`, `echo …`) is checked in diff review. Jobs that do not run
on requests are also listed there with a reason. For each artifact that a
release needs, the `Download the build` step has exactly one
`gh run download` command with a checked run number, one `--name` and one
`--dir`. The directory must match `DIST` for macOS or `DIST_SERVER` for Linux
in the step that runs `release.mjs`. Exactly one step of the jobs that the
result job waits for uploads each artifact, with `if-no-files-found: error`,
without `if` and `continue-on-error`. Its `path` lists the files the release
needs. Lines starting with `!` are forbidden. Of GitHub Actions expressions, the
path `${{ runner.temp }}/server/*` is allowed for Linux. The result job first
gets the script (`actions/checkout`), and a workflow with a required check runs
on every request to `main` (without `paths`, `branches-ignore` and `branches`
without `main` on `pull_request`). The test checks the exact set of events:
`pull_request_target`, `merge_group`, `workflow_call` and `workflow_run` are not
in it, and `Bots end-to-end` has a manual run, without which a rename (below)
cannot be done. If such a workflow runs on push, `push` has only `branches` and
`paths`; `branches` is required, it contains `main` and only branch names,
without patterns (`*`, `?`, `+`, `[`, `]`, `!`). Without `branches` the
workflow would also run on tag pushes, and GitHub does not apply `paths` to
tags. Both `Desktop` workflows have `paths`, and both run on push to `main`:
without this the build has no bb test run for a release.

## Comparing and applying

`node scripts/protect-main.mjs` without a flag changes nothing: it reads the
settings of the repository named in the file and prints each difference as a
line. Exit code 0 means GitHub requires what is in the file; 1 means there are
differences; 2 means GitHub could not be read (no rights, no network, a truncated
answer or one of the wrong shape) or GitHub answers for another repository; this
is not a difference.

The script always talks to github.com (`gh api --hostname github.com`),
whatever is in `GH_HOST`: the file names a repository on github.com. It runs
`gh` without `GH_DEBUG` and `DEBUG`, so that `gh` does not print debug output.

First the script asks GitHub about the repository itself and compares
`full_name` from the answer with `repository` in the file: a renamed or
transferred repository also answers under the old name, through a redirect. If
the names differ, the script names both and stops, reading and writing nothing
more: the name in the file must be fixed.

An answer to a read is accepted only if `gh` finished successfully, GitHub
answered with a 2xx code and the body is a whole JSON of the shape the script
expects. An empty or truncated body is a read error, not an empty setting. A
branch is considered unprotected only on a 404 answer in which the GitHub message
is exactly `Branch not protected`; any other 404 is a read error.

The script checks the answers by the rules below. If an answer cannot be read,
the script exits with code 2 and writes nothing more.

- the branch protection is an object, its `url` ends with the address that the
  script asked (`/repos/<repository>/branches/<branch>/protection`);
- the `enabled` of the switches is `true` or `false`; a switch named in the file
  is exactly such an object if it is in the answer. A switch that is not in the
  answer is considered off;
- in `required_status_checks` (if it is not `null`) `strict` is `true` or
  `false`, and there is a `checks` list, and every check has a name (`context`)
  and an app (`app_id`, a number or `null`). An answer with only the old
  `contexts` list is not read: the app is not visible in it;
- `required_pull_request_reviews` and `restrictions`, if present and not `null`,
  are objects. In the review rules two boolean fields are required,
  `dismiss_stale_reviews` and `require_code_owner_reviews`. In the restrictions
  entry four strings with addresses and the lists of users, teams and apps are
  required. In known optional fields the script also checks the types. A missing
  field or `null` instead of the whole object means the setting is off;
- in the Actions settings `enabled` is present and equals `true` or `false`;
  other fields named in the file, if present, have the same type as in the file.
  When Actions are disabled, GitHub does not return these fields: this is a
  difference ("GitHub reports no value"), and `--apply` writes it;
- in the GraphQL answer `requiresDeployments` and `pageInfo.hasNextPage` are
  `true` or `false`, `mergeQueue` is `null` or an object; if any of them is
  missing, the answer is not read;
- REST and GraphQL must agree on whether the branch has a classic protection
  rule. If REST returned a protection object, GraphQL must return an object in
  `branchProtectionRule`. If REST returned 404 with `Branch not protected`,
  `branchProtectionRule` must be `null`. On a mismatch the script names both
  answers. This comparison checks that the rule exists. Look in the GitHub
  settings for the branch name or pattern that the rule applies to.

What is compared: the Actions settings from the file; the required checks
together with the source app; reviews and write restrictions; every branch
switch that GitHub returns, including those not named in the file (they must be
off: this is how the `lock_branch` branch lock and a setting that GitHub adds
later become visible); required commit signatures; rules from rulesets; and
three things that the REST answer about a branch does not show, so the script
reads them through GraphQL from the single classic rule that GitHub applies to
the branch (`ref(qualifiedName: "refs/heads/main").branchProtectionRule`; if
there is no such branch, the comparison failed):

- `required_deployment_environments`: the environments that the rule requires
  code to be deployed to before merge;
- `bypass_force_push_allowances`: whom the rule allows to `push --force` though
  it is off for others (REST in this case answers that nobody may rewrite
  history);
- `merge_queue`: whether a merge queue is enabled for the branch: with it the
  required checks must also report on the `merge_group` event, otherwise merges
  stop.

Not compared: who can run workflows from forks and the permissions of the
workflow token; these are separate repository settings.

`node scripts/protect-main.mjs --apply`:

- prints the same differences;
- refuses to change anything if the file in the working folder does not match
  the file in `main` on GitHub: only what is merged and reviewed is applied;
- reads GitHub once more and decides from this reading what to send. It writes
  only what differs, in parts: the Actions settings (`actions`), the list of
  required checks (`required checks`, by a separate request if only it differs in
  the branch protection) or the whole branch protection (`branch protection`),
  the signatures (`required signatures`). The script does not change rulesets and
  the three settings read through GraphQL, they are removed in the settings;
- rereads everything after each request. This reading decides both the fate of
  the request and what to send next: before each request the remaining part is
  computed again, and a part that GitHub already shows as in the file is not sent
  (even if someone else fixed it). Each part is sent at most once per run;
- a request succeeded when the reading after it shows its part as in the file,
  whatever the answer was; for the check list and signatures this also means that
  the branch has protection. Otherwise the request failed, even if GitHub
  answered with success. The answer is unreliable both ways: after a redirect
  `gh` shows the answer to the GET that the request turned into, and the answer
  to a write that was made may not arrive (a broken connection, a server failure
  on the way, `gh` did not finish in a minute and was stopped);
- the answer is printed only as an explanation: the code from the status line
  (`gh api --include`), not from the message text, and the GitHub message; if
  there is no answer, the last non-empty line that `gh` printed to stderr, cut to
  300 characters with `…`. Headers are not printed. There are no retries and no
  waiting;
- the output speaks only about what is visible: "Sent, and GitHub showed each as
  the file says after its request: …" says which parts were sent and shown as in
  the file after their request (the script does not know who exactly wrote them
  so); a part that was not sent is not named there. If GitHub shows a part as in
  the file but the answer was an error, this is said separately;
- on the first failed request it stops, does not send the next ones, and writes
  "Not as the file says after it was sent: <part>", which differences of this
  part went away since the reading before the request, which remain, and the
  answer. The next line speaks only about the parts sent earlier ("Sent before
  it, …" or "Nothing was sent before it.");
- at the end it prints the differences read after the last request; code 0 only
  if there are none. If rereading after a request failed, it prints which parts
  were sent earlier and shown as in the file, and after which request the reading
  failed, with the answer to it; exit code 2, and the state must be checked with
  a comparison without the flag.

## How to change

A new workflow for requests, a new job in a workflow with `changes`, a job
rename, a new path: `scripts/lib/workflows.test.mjs` (part of `pnpm run check`)
checks all of these. If the list of required checks or another setting changes:

1. the change to `.github/main-protection.json` goes as an ordinary request;
2. after the merge, run `node scripts/protect-main.mjs --apply` from a fresh
   `main` (needs `gh` with repository administrator rights);
3. `node scripts/protect-main.mjs` without a flag confirms the result;
4. open requests are updated with the fresh `main` to get all checks.

A required job cannot be renamed by merging one request: GitHub waits for the
old name, and the request no longer produces it. The order is three requests:

1. add a second result job with the new name next to the old one: the same
   `if: always()`, `needs` and the step with the verdict script. The tests treat
   every such job as a result job, and each waits for all working jobs. Merge;
2. make sure that the new name is present as a fresh green status from GitHub
   Actions both on the last commit of `main` and on an open request; only then
   replace the name in `.github/main-protection.json`, merge, apply, compare.
   `Desktop` and `Desktop bb tests` get the status on `main` by themselves: the
   merge of step 1 changes their file, and the push runs them.
   `Bots end-to-end` has no run on push: run it on `main` by hand (Actions →
   Bots end-to-end → Run workflow, branch `main`), and check the new name on a
   request on any open request updated with the fresh `main`;
3. remove the job with the old name.

The tests in `scripts/lib/workflows.test.mjs` pass at each of the three steps:
the file runs itself in full on snapshots of all three steps for every workflow
with `changes`, with a new job id and name that no job of the workflow has (id)
and that no job or required check of the repository has (name). It runs itself in
full once more on three snapshots of such a rename in `Bots end-to-end`. For the
new job the tests take `renamed_result` and `Bots smoke result` if they are free,
or pick a free id and name.

## If a check is stuck and nothing can be merged

The script from a branch is not applied, and the file cannot be merged at this
moment, so the repair is targeted and manual:

1. run the comparison and save its output together with the current check list
   (`gh api repos/1ma-ai/1ma/branches/main/protection/required_status_checks`);
2. in the GitHub settings (Settings → Branches → the rule for `main`) remove only
   the stuck check, do not touch the rest;
3. merge the fix for the reason the check got stuck;
4. restore the check: `node scripts/protect-main.mjs --apply` from a fresh `main`
   writes only the check list if the branch has protection and only it differs;
   otherwise it writes the whole branch protection. The comparison without a flag
   must give code 0;
5. record in an issue what was weakened, for how long and why.

Until step 4 is done, the comparison shows the difference; this is the reminder.

## Action updates

Once a month Dependabot proposes new action commits in one request
(`.github/dependabot.yml`). The request passes the same checks; before the merge,
check that only the `uses:` lines changed and that the versions in the comments
are releases of the actions themselves.
