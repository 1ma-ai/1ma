# Contributing to 1ma

**Bugs and ideas are welcome.** Open an [issue](https://github.com/1ma-ai/1ma/issues);
[docs/filing-issues.md](docs/filing-issues.md) shows what makes a good one.

**Code: please agree on it first.** Describe the change in an issue and wait for our
answer before you write it. We are a small team, and a pull request we did not agree on
may stay without a review.

## Work on the code

This repository holds the 1ma plugins (`plugins/`) and the way 1ma is made from
[bb](https://github.com/get-bb/bb) (`desktop/`). You need Node.js 24 or newer and pnpm.

```sh
git clone https://github.com/1ma-ai/1ma.git && cd 1ma
corepack enable
pnpm install
pnpm run check
pnpm run build
```

The Mac app and the server package are built in GitHub Actions.

## A pull request

- One plugin or one topic, on a branch from `main`, with a link to the issue.
- `pnpm run check` and `pnpm run build` pass.
- A fix comes with a test that fails without it.
- If a plugin changed, its `README.md` and `PLUGIN_OVERVIEW.md` say so.
- Your change is published under the [MIT License](LICENSE).
