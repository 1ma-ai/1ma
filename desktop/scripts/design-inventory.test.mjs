import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  DESIGN_DIR,
  checkDesignInventory,
  checkPluginsDesign,
  plainRedText,
  scanDesign,
} from "./design-inventory.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "1ma-design-inventory-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function tree(files) {
  const root = mkdtempSync(path.join(scratch, "tree-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

const row = (file, line) => JSON.stringify([file, line]);

describe("the inventory of corners and shadows in the prepared bb tree", () => {
  test("lists every line of the app, shared UI and bundled plugins that sets a corner or a shadow", () => {
    const root = tree({
      "apps/app/src/components/ui/theme.css": [
        "@theme inline {",
        "  --radius-md: var(--radius);",
        "  --shadow-xs: var(--shadow-xs);",
        "  --color-card: var(--card);",
        "}",
        ".frame { border-radius: 12px; box-shadow: none; }",
      ].join("\n"),
      "packages/shared-ui/src/components/ui/dialog.tsx": [
        'const POPUP = "border bg-background p-6 shadow-sm sm:rounded-lg";',
        '<span className="text-xs">plain</span>',
        'const RING = "rounded-[calc(var(--radius)-1px)] inset-shadow-[0_1px_white]";',
      ].join("\n"),
      "plugins/thread-list/app/rows/ThreadRow.tsx": [
        'className="absolute inset-0 rounded-md outline-none"',
        "style={{ borderRadius: 6, boxShadow: shadow }}",
      ].join("\n"),
    });
    assert.deepEqual(scanDesign(root), [
      row("apps/app/src/components/ui/theme.css", "--radius-md: var(--radius);"),
      row("apps/app/src/components/ui/theme.css", "--shadow-xs: var(--shadow-xs);"),
      row(
        "apps/app/src/components/ui/theme.css",
        ".frame { border-radius: 12px; box-shadow: none; }",
      ),
      row(
        "packages/shared-ui/src/components/ui/dialog.tsx",
        'const POPUP = "border bg-background p-6 shadow-sm sm:rounded-lg";',
      ),
      row(
        "packages/shared-ui/src/components/ui/dialog.tsx",
        'const RING = "rounded-[calc(var(--radius)-1px)] inset-shadow-[0_1px_white]";',
      ),
      row(
        "plugins/thread-list/app/rows/ThreadRow.tsx",
        'className="absolute inset-0 rounded-md outline-none"',
      ),
      row(
        "plugins/thread-list/app/rows/ThreadRow.tsx",
        "style={{ borderRadius: 6, boxShadow: shadow }}",
      ),
    ]);
  });

  test("records a declaration that goes on over several lines as one row, so a change on a later line is a change", () => {
    const files = (blur) => ({
      "apps/app/src/components/ui/theme.css": [
        ".dark {",
        "  --shadow-lg:",
        `    inset 0 1px rgb(255 255 255 / 4%), 0 24px ${blur}px -20px rgb(0 0 0 / 90%);`,
        "  --ansi-0: #858585;",
        "}",
      ].join("\n"),
      "plugins/git/ui/Panel.tsx": [
        "style={{",
        "  boxShadow:",
        `    "0 1px ${blur}px black",`,
        "}}",
      ].join("\n"),
    });
    const root = tree(files(72));
    assert.deepEqual(scanDesign(root), [
      row(
        "apps/app/src/components/ui/theme.css",
        "--shadow-lg: inset 0 1px rgb(255 255 255 / 4%), 0 24px 72px -20px rgb(0 0 0 / 90%);",
      ),
      row("plugins/git/ui/Panel.tsx", 'boxShadow: "0 1px 72px black",'),
    ]);
    const lockPath = path.join(scratch, "multiline.json");
    checkDesignInventory(root, { lockPath, update: true });
    assert.throws(
      () => checkDesignInventory(tree(files(64)), { lockPath }),
      /2 new or changed, 2 gone/,
    );
  });

  test("leaves out tests, stories, built files, comments, code that only names a shadow DOM, and the rest of bb", () => {
    const root = tree({
      "apps/app/src/components/ui/button.test.tsx": 'expect(cls).toContain("rounded-md");',
      "apps/app/src/components/ui/button.stories.tsx": 'args: { className: "rounded-xl" },',
      "apps/app/src/components/__tests__/row.tsx": 'const row = "rounded-sm";',
      "plugins/thread-list/dist/app.js": 'e="rounded-md"',
      "plugins/thread-list/node_modules/x/index.ts": 'const x = "rounded-md";',
      "apps/app/src/lib/portal.ts": [
        "// rounded-md corners come from the popup",
        "/**",
        " * a soft shadow-md under menus",
        " * and rounded-lg cards",
        " */",
        "/* rounded-sm in one line */",
        "const root = host.shadowRoot ?? host.attachShadow({ mode: 'open' });",
      ].join("\n"),
      "apps/server/src/render.ts": 'const card = "rounded-lg";',
      "apps/mobile/global.css": "--radius-md: 8px;",
    });
    assert.deepEqual(scanDesign(root), []);
  });

  test("records a corner or shadow in every source form: any border radius property, a class list, a CSS rule on every element, and plain JavaScript files", () => {
    const root = tree({
      "plugins/cards/app/Card.jsx":
        'export const Card = () => <div className="rounded-lg shadow-md" />;',
      "plugins/cards/app/frame.mjs": "export const frame = { borderRadius: 12 };",
      "plugins/cards/app/legacy.js": 'node.style.boxShadow = "none";',
      "plugins/cards/app/old.cjs": 'module.exports = "rounded-sm";',
      "apps/app/src/components/ui/tabs.tsx": [
        "style={{ borderTopLeftRadius: 8, borderBottomRightRadius: radius }}",
        'className="rounded-lg shadow-md"',
      ].join("\n"),
      "apps/app/src/components/ui/reset.css": [
        "/* every element */",
        "* { border-radius: 19px; }",
        "*:focus-visible { box-shadow: none; }",
      ].join("\n"),
    });
    assert.deepEqual(scanDesign(root), [
      row("apps/app/src/components/ui/reset.css", "* { border-radius: 19px; }"),
      row("apps/app/src/components/ui/reset.css", "*:focus-visible { box-shadow: none; }"),
      row("apps/app/src/components/ui/tabs.tsx", 'className="rounded-lg shadow-md"'),
      row(
        "apps/app/src/components/ui/tabs.tsx",
        "style={{ borderTopLeftRadius: 8, borderBottomRightRadius: radius }}",
      ),
      row(
        "plugins/cards/app/Card.jsx",
        'export const Card = () => <div className="rounded-lg shadow-md" />;',
      ),
      row("plugins/cards/app/frame.mjs", "export const frame = { borderRadius: 12 };"),
      row("plugins/cards/app/legacy.js", 'node.style.boxShadow = "none";'),
      row("plugins/cards/app/old.cjs", 'module.exports = "rounded-sm";'),
    ]);
  });

  test("lists quiet text faded once more, and no other text", () => {
    const faded = '<p className="mt-0.5 text-xs text-subtle-foreground/75">';
    assert.deepEqual(
      scanDesign(
        tree({
          "apps/app/src/a.tsx": `${faded}\n<p className="text-xs text-subtle-foreground">\n<i className="text-muted-foreground/70">`,
        }),
      ),
      [row("apps/app/src/a.tsx", faded)],
    );
  });

  test("counts a line each time it appears, so a second identical site is new", () => {
    const line = 'className="rounded-md border"';
    const once = scanDesign(tree({ "apps/app/src/a.tsx": line }));
    const twice = scanDesign(tree({ "apps/app/src/a.tsx": `${line}\n${line}` }));
    assert.equal(once.length, 1);
    assert.equal(twice.length, 2);
  });

  test("passes when the tree matches the lock, fails on a new or changed site, and writes the lock on request", () => {
    const lock = path.join(scratch, "inventory.json");
    const before = tree({ "apps/app/src/a.tsx": 'className="rounded-md border"' });
    checkDesignInventory(before, { lockPath: lock, update: true });
    assert.match(readFileSync(lock, "utf8"), /rounded-md border/);
    checkDesignInventory(before, { lockPath: lock, update: false });

    const changed = tree({
      "apps/app/src/a.tsx": 'className="rounded-lg border"',
      "plugins/git/app/b.tsx": 'className="shadow-md"',
    });
    assert.throws(
      () => checkDesignInventory(changed, { lockPath: lock, update: false }),
      (error) =>
        /2 new or changed, 1 gone/.test(error.message) &&
        error.message.includes('- ["apps/app/src/a.tsx","className=\\"rounded-md border\\""]') &&
        error.message.includes('+ ["plugins/git/app/b.tsx","className=\\"shadow-md\\""]') &&
        error.message.includes("--update-design-lock"),
    );
    checkDesignInventory(changed, { lockPath: lock, update: true });
    checkDesignInventory(changed, { lockPath: lock, update: false });
  });
});

describe("the inventory of corners and shadows in 1ma's own plugins", () => {
  test("lists the plugins' sites and nothing from 1ma's tooling, tests or built files", () => {
    const lockPath = path.join(scratch, "plugins.json");
    const root = tree({
      "plugins/1ma-bots/src/ui/bot-pages.tsx": 'className="rounded-md border"',
      "plugins/1ma-bots/src/ui/bot-pages.test.tsx": 'expect(x).toContain("rounded-md");',
      "plugins/1ma-bots/dist/app.js": 'e="rounded-md"',
      "desktop/scripts/tool.mjs": 'const site = "rounded-md";',
      "e2e/bots/check.mjs": 'const site = "shadow-lg";',
    });
    checkPluginsDesign(root, { lockPath, update: true });
    assert.equal(
      readFileSync(lockPath, "utf8"),
      `[\n${row("plugins/1ma-bots/src/ui/bot-pages.tsx", 'className="rounded-md border"')}\n]\n`,
    );
  });

  test("fails on a new or changed site of a plugin and names the command that rewrites the lock", () => {
    const lockPath = path.join(scratch, "plugins-changed.json");
    checkPluginsDesign(
      tree({ "plugins/1ma-sidebar/1ma/BotsBlock.tsx": 'className="rounded-md"' }),
      {
        lockPath,
        update: true,
      },
    );
    assert.throws(
      () =>
        checkPluginsDesign(
          tree({ "plugins/1ma-sidebar/1ma/BotsBlock.tsx": 'className="rounded-compact"' }),
          { lockPath },
        ),
      (error) =>
        /1ma's plugins/.test(error.message) &&
        /1 new or changed, 1 gone/.test(error.message) &&
        error.message.includes("pnpm run design:update"),
    );
  });

  test("1ma's own plugins write errors in the red meant for text", () => {
    const { own, wrong } = plainRedText(path.resolve(DESIGN_DIR, "../.."));
    assert.ok(own.includes("1ma-bots/app.tsx"));
    assert.deepEqual(wrong, []);
  });

  test("plain red text is named in another repository's plugins, a red fill is not", () => {
    const root = tree({
      "plugins/1ma-other/app.tsx": '<p className="text-destructive">no</p>',
      "plugins/1ma-other/fill.tsx": '<p className="bg-destructive text-destructive-text">ok</p>',
      "plugins/1ma-other/components/ui/button.tsx": '<b className="text-destructive" />',
    });
    assert.deepEqual(plainRedText(root).wrong, ["1ma-other/app.tsx"]);
  });

  test("the plugins in this repository match desktop/design/plugins.json", () => {
    checkPluginsDesign(path.resolve(DESIGN_DIR, "../.."));
  });
});
