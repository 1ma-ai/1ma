# Home Dashboard

A compact task board under the composer on the bb home screen. Three lanes:
Needs you, Running, Done. The lane layout logic is in `grouping.ts`, the tests
are in `grouping.test.ts`. It requires the Focus Board plugin to be enabled on
the same bb server (the "done" marks come from its RPC `done_list`).

## Development

```sh
pnpm install            # from the repository root
pnpm --filter 1ma-home-dashboard run test
pnpm --filter 1ma-home-dashboard run typecheck
pnpm --filter 1ma-home-dashboard run build    # bb plugin build → dist/
```

Install on a bb server from this directory: `bb plugin install .`; after changes
`bb plugin reload 1ma-home-dashboard`.

## History

0.2.2 (02.12.2026): a conversation with an agent is called a task in the
interface and help.

The plugin was written for personal work in bb (October 2026) and moved into the
1ma monorepo without changes in behaviour. Renamed to `1ma-home-dashboard`
during the rebranding on 30.10.2026.

0.2.1 (01.11.2026): the columns are visible without Focus Board too (one line at
the top says that it is unavailable), a long column is shown 50 cards at a time,
on a phone the columns have no nested scrolling, a broken task date does not
crash the block, a hidden tab does not poll Focus Board; texts are collected in
`strings.ts` without changing the wording.
