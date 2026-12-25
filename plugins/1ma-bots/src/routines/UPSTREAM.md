# Source

The files below are copied without changes from the built-in plugin
`plugins/automations` of the bb repository (https://github.com/get-bb/bb, MIT,
Copyright (c) 2026 Michael Yong), tag `desktop-v0.52.0`, commit
`d7a3c5d715c00f32decdbaf309e9b74e1ae89de7`
("Prepare bb-app 0.52.0 (#9294)", 2026-12-10),
taken on 16.12.2026:

| Here                       | In bb                                                                                                    |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| `schedule-helpers.ts`      | `plugins/automations/src/schedule-helpers.ts`                                                            |
| `retry-handoff.ts`         | `plugins/automations/src/retry-handoff.ts`                                                               |
| `schedule-helpers.test.ts` | the `describe("schedule helpers")` block from `plugins/automations/src/automations.test.ts`, its imports |

They import no helper modules of their own; the external dependencies are
`cron-parser` (^5.10.3, as in bb) and `zod`. `retry-handoff.ts` has no separate
tests in bb (`server-harness.test.ts` checks it through the whole plugin), so its
tests in `retry-handoff.test.ts` were written in 1ma.

1ma's own code is in the other files of this directory; these three files are not
edited.

## Updating to a new bb release

1. Compare the three files with the same pair of paths in the new tag.
2. Port the changes in one "upstream port" commit, without mixing them with 1ma
   edits, and update the tag, commit and date here.
3. Run the plugin tests: `schedule.test.ts` and `scheduler.test.ts` check the
   behaviour that 1ma relies on (the time change, the provider-retry decision).

# Orca

The files in `orca/` are copied without changes from
[Orca](https://github.com/stablyai/orca) (MIT, Copyright (c) 2026 Lovecast Inc.,
the license text is in the plugin's `THIRD_PARTY_NOTICES.md`), commit
`cadff971545dcc4d1d8e523c44f4d3d173b15453` (2026-12-10),
taken on 10.12.2026:

| Here                                          | In Orca                                                         |
| --------------------------------------------- | --------------------------------------------------------------- |
| `orca/webhook-matcher.ts`                     | `cloud/packages/connector-contract/src/webhook-matcher.ts`      |
| `orca/webhook-matcher.test.ts`                | `cloud/packages/connector-contract/src/webhook-matcher.test.ts` |
| `orca/quoted-text-fence.ts`                   | `src/shared/quoted-text-fence.ts`                               |
| `orca/quoted-text-fence.test.ts`              | `src/shared/quoted-text-fence.test.ts`                          |
| `orca/text/surrogate-safe-text-slice.ts`      | `src/shared/text/surrogate-safe-text-slice.ts`                  |
| `orca/text/surrogate-safe-text-slice.test.ts` | `src/shared/text/surrogate-safe-text-slice.test.ts`             |

There are no external dependencies. Orca's formatting is kept, so the directory is
excluded from `oxfmt` and `oxlint`. `untrustedContent` in `quoted-text-fence.ts`
writes a line with the Orca name and 1ma does not use it: 1ma takes
`fenceQuotedText` and `inlineUntrusted`. Updating works as above: compare the files
with the new commit and port them in one "upstream port" commit.
