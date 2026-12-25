# Orca

The files in `orca/` are copied without changes from
[Orca](https://github.com/stablyai/orca) (MIT, Copyright (c) 2026 Lovecast Inc.,
the license text is in the plugin's `THIRD_PARTY_NOTICES.md`), commit
`bd2acd9024a37b54623b134eb1a31a331964da86` (2026-12-13), taken on 13.12.2026. The
directories inside `orca/` repeat the Orca paths, so that relative imports stay the
same:

| Here                                                 | In Orca                                             |
| ---------------------------------------------------- | --------------------------------------------------- |
| `orca/main/telegram/telegram-format.ts`              | `src/main/telegram/telegram-format.ts`              |
| `orca/main/telegram/telegram-format.test.ts`         | `src/main/telegram/telegram-format.test.ts`         |
| `orca/main/telegram/telegram-markdown-code.ts`       | `src/main/telegram/telegram-markdown-code.ts`       |
| `orca/main/telegram/telegram-markdown-links.ts`      | `src/main/telegram/telegram-markdown-links.ts`      |
| `orca/main/telegram/telegram-claim-codes.ts`         | `src/main/telegram/telegram-claim-codes.ts`         |
| `orca/shared/markdown/markdown-inline-code-spans.ts` | `src/shared/markdown/markdown-inline-code-spans.ts` |
| `orca/shared/markdown/markdown-code-span-runs.ts`    | `src/shared/markdown/markdown-code-span-runs.ts`    |
| `orca/shared/markdown/markdown-code-span-scanner.ts` | `src/shared/markdown/markdown-code-span-scanner.ts` |
| `orca/shared/markdown/markdown-fence-scanner.ts`     | `src/shared/markdown/markdown-fence-scanner.ts`     |

There are no external dependencies (only `node:crypto`). Orca's formatting is kept,
so the directory is excluded from `oxfmt` and `oxlint`. 1ma's own code is in the
other files of `src/telegram/`.

## 1ma edits

One edit, in a separate commit after the copy: `!` assertions were added to index
accesses in `markdown-code-span-runs.ts` and `markdown-fence-scanner.ts`
(11 places), because the 1ma `tsconfig` turns on `noUncheckedIndexedAccess` and
Orca's does not. Behaviour does not change. In `telegram-claim-codes.ts` a check
with `consume = false` leaves the code valid until the company contact is checked.

## Updating

Compare the files with the new Orca commit and port them in one "upstream port"
commit, then add the `!` assertions again where `tsc` requires them, in a separate
commit, and keep the check of a code without consuming it.
