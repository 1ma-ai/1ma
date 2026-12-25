# bb corners and shadows by role

The rules by role are in `docs/design-system.md`. Patch
`0028` in the bb base sets the step values. Patch `0029` in the components
chooses the step by role. The steps and roles repeat t3code as a whole.

## What is here

- `inventory.json`: an inventory of all lines of the prepared bb tree (after
  the 1ma patches, before the rename) that set a corner or a shadow: the
  `rounded*` and `shadow*` classes, `borderRadius` and `boxShadow` in code,
  `border-radius` and `box-shadow` in CSS, the `--radius*` and `--shadow*`
  definitions, and also gray text with extra muting
  (`text-subtle-foreground/75`). The scope is `apps/app/src`,
  `packages/shared-ui/src` and the built-in plugins `plugins/`, without tests,
  stories and built files. A line is recorded as `[file, line text]`; identical
  lines of one file are recorded as many times as they occur.
- The file is generated. Do not edit it by hand: `node desktop/scripts/prepare.mjs
--out <folder> --update-design-lock`. Preparation without the flag fails if the
  tree differs from the inventory, and shows the new and the removed lines.
- `plugins.json`: the same inventory for the 1ma plugins (the `plugins/`
  folder of this repository, without tests and built files).
  `pnpm run design:update` writes it; the test
  `desktop/scripts/design-inventory.test.mjs` (part of `pnpm run check`) fails
  if the plugins differ from the inventory. Check the diff against the same
  role tables.

## How to check the inventory diff

Every new or changed line gets the step of its role according to the tables of
the design system, `docs/design-system.md` (scale, corners and shadows by role,
control states). If bb chose a different step for a role, fix it in patch
`0029` (or in a new patch with a maintainer's consent), not in the inventory. A
line with the correct step is simply accepted. Muted gray text stays only on
arrows, icons and section names; explanations lose the muting.
