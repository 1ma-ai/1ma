# Orca

The files in `orca/` are copied from [Orca](https://github.com/stablyai/orca)
(MIT, Copyright (c) 2026 Lovecast Inc., the license text is in the plugin's
`THIRD_PARTY_NOTICES.md`), commit `eba55227c6f1204a0812251e3ffd7e6bf561b271`
(2026-12-14), taken on 14.12.2026. The directories inside `orca/` repeat the Orca
paths, so that relative imports stay the same:

| Here                                                  | In Orca                                                              |
| ----------------------------------------------------- | -------------------------------------------------------------------- |
| `orca/shared/connectors/slack-local-paths.ts`         | `src/shared/connectors/slack-local-paths.ts`                         |
| `orca/shared/connectors/slack-local-paths.test.ts`    | `src/shared/connectors/slack-local-paths.test.ts`                    |
| `orca/shared/connectors/slack-local-path-patterns.ts` | `src/shared/connectors/slack-local-path-patterns.ts`                 |
| `orca/shared/connectors/slack-message-markup.ts`      | `src/shared/connectors/slack-message-markup.ts`                      |
| `orca/shared/connectors/slack-message-markup.test.ts` | `src/shared/connectors/slack-message-markup.test.ts`                 |
| `orca/shared/connector-bot-slack-contract.ts`         | `src/shared/connector-bot-slack-contract.ts`, lines 7–25 and 158–175 |
| `orca/shared/connector-asker-prompt.ts`               | `src/shared/connector-asker-prompt.ts`, lines 33 and 43–52           |

From `connector-bot-slack-contract.ts` only two pieces are taken, without changes:
the check of the kind of a pasted key (`slackConfigTokenKind`) and the cleanup of
the Slack refusal reason (`sanitizeSlackRefusalDetail`); the rest of the file is the
Orca cloud contract, which 1ma does not have. From `connector-asker-prompt.ts` only
the person's name in the line for the agent (`shownName`) and its length limit are
taken. There are no external dependencies. Orca's formatting is kept, so the
directory is excluded from `oxfmt` and `oxlint`. 1ma's own code is in the other
files of `src/slack/`.

## 1ma edits

In a separate commit after the copy: one test was removed from
`slack-message-markup.test.ts` ("draws a link to the URL Slack sent…"), which
parses Markdown with the `remark-parse` and `unified` packages; the plugin does not
have them, and 1ma does not use `slackMarkupShownText`, which the test checks. The
second commit: `!` assertions were added to index accesses in
`slack-local-paths.ts` (10 places), because the 1ma `tsconfig` turns on
`noUncheckedIndexedAccess` and Orca's does not. Behaviour does not change. The third
commit: `shownName` in `connector-asker-prompt.ts` is marked `export`, because in
Orca the file itself calls it, and in 1ma `setup.ts` does. There are no other edits.
