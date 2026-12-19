import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  diffInventory,
  formatInventory,
  loadRules,
  PLACEHOLDER,
  rebrandProse,
  rebrandString,
  rebrandTree,
  requireEveryRuleMatches,
  withOneMaCommit,
} from "./rebrand.mjs";

// Rules limited to one file or folder of bb's tree name files these fixtures do
// not have.
const loaded = loadRules();
const general = (entries = []) => entries.filter((entry) => entry.file === undefined);
const rules = {
  ...loaded,
  renames: loaded.renames.map(({ directories: _directories, ...rename }) => rename),
  renameFiles: [],
  replace: general(loaded.replace),
  keep: general(loaded.keep),
  product: general(loaded.product),
  vocabulary: new Map([
    ["thread", new Set(["list", "show", "tell", "spawn"])],
    ["server", new Set(["move", "export", "import"])],
    ["plugin", new Set(["install", "build", "config"])],
    ["status", new Set()],
  ]),
};
const prose = (text) => rebrandProse(text, rules).result;
const kinds = (text) => rebrandProse(text, rules).decisions.map((decision) => decision.kind);

describe("product mentions", () => {
  test("become 1ma in prose, including possessives and capitals", () => {
    assert.equal(prose("Relaunch bb to finish updating"), "Relaunch 1ma to finish updating");
    assert.equal(
      prose("Plugin code and diff renderers on bb's Diff tab"),
      "Plugin code and diff renderers on 1ma's Diff tab",
    );
    assert.equal(
      prose("BB worktrees are the managed checkouts BB tracks."),
      "1ma worktrees are the managed checkouts 1ma tracks.",
    );
  });

  test("a CLI command word after a determiner is still the product", () => {
    assert.equal(prose("Could not reach this bb server"), "Could not reach this 1ma server");
    assert.equal(prose("Edit the bb plugin"), "Edit the 1ma plugin");
    assert.equal(
      prose("requires a bb thread with a live host"),
      "requires a 1ma thread with a live host",
    );
  });
});

describe("commands are renamed with the CLI", () => {
  test("the CLI is named 1ma in capitals too", () => {
    assert.equal(
      prose("Tell agents about the BB CLI, threads, and links."),
      "Tell agents about the 1ma CLI, threads, and links.",
    );
    assert.equal(prose("BB CLI skill"), "1ma CLI skill");
    assert.equal(
      prose("Install the bb CLI for use outside bb."),
      "Install the 1ma CLI for use outside 1ma.",
    );
  });

  test("a known subcommand, flag, placeholder or alternative follows", () => {
    assert.equal(
      prose("Cancel it with bb server move status."),
      "Cancel it with 1ma server move status.",
    );
    assert.equal(
      prose("bb plugin config <id> set <key> <value>"),
      "1ma plugin config <id> set <key> <value>",
    );
    assert.equal(prose("bb file read|write|list ..."), "1ma file read|write|list ...");
    assert.equal(prose("bb settings --json"), "1ma settings --json");
  });

  test("a lead word, a code span, a usage string or a quick-start line marks a command", () => {
    assert.equal(prose("Run bb thread show to inspect it."), "Run 1ma thread show to inspect it.");
    assert.equal(
      prose("Use `bb thread tell <id>` and bb is fine"),
      "Use `1ma thread tell <id>` and 1ma is fine",
    );
    assert.equal(prose('usage: "bb todo add <text>"'), 'usage: "1ma todo add <text>"');
    assert.equal(
      prose("Quick start:\n  bb status\n  bb thread list"),
      "Quick start:\n  1ma status\n  1ma thread list",
    );
  });

  test("a code span is renamed when it holds a command and stays when it holds code", () => {
    assert.equal(
      prose("Run `bb 1ma-sidebar list --json` or `bb status`."),
      "Run `1ma 1ma-sidebar list --json` or `1ma status`.",
    );
    assert.equal(
      prose("The `bb` command and the `bb` CLI; prefer bare `bb` on PATH."),
      "The `1ma` command and the `1ma` CLI; prefer bare `1ma` on PATH.",
    );
    assert.equal(
      prose("Read `bb.server`, call `bb.cli(args)` or `(bb) => x`; the `bb` object is null."),
      "Read `bb.server`, call `bb.cli(args)` or `(bb) => x`; the `bb` object is null.",
    );
    assert.equal(
      prose("Messages begin with `[bb message from thread:<id>]`; answer with `bb thread tell`."),
      "Messages begin with `[bb message from thread:<id>]`; answer with `1ma thread tell`.",
    );
    assert.equal(prose("Sign in with `bb connect`."), "Sign in with `bb connect`.");
    assert.equal(prose("Set `BB_CLI` or install `bb-app`."), "Set `BB_CLI` or install `bb-app`.");
  });

  test("a bare `bb` is the executable when the words around it say so", () => {
    assert.equal(
      prose("If the plugin cannot find `bb`, the daemon-managed `bb` executable is used."),
      "If the plugin cannot find `1ma`, the daemon-managed `1ma` executable is used.",
    );
    assert.equal(
      prose("Never replace another `bb`; a later `bb` call fails, so `bb` is not on PATH."),
      "Never replace another `1ma`; a later `1ma` call fails, so `1ma` is not on PATH.",
    );
    assert.equal(
      prose("A captured `bb` from a previous load throws; the fake host's `bb` satisfies it."),
      "A captured `bb` from a previous load throws; the fake host's `bb` satisfies it.",
    );
  });

  test("a cloud subcommand of the CLI in code is a command; the service stays bb", () => {
    assert.equal(
      prose("Sign in with `bb account login`, then `bb connect servers` lists them."),
      "Sign in with `1ma account login`, then `1ma connect servers` lists them.",
    );
    assert.equal(
      prose("Use `bb account login|status|logout` or `bb connect status|on|off|shares`."),
      "Use `1ma account login|status|logout` or `1ma connect status|on|off|shares`.",
    );
    const fenced = (line) =>
      rebrandString(line, { kind: "code-block", file: "plugins/x/skills/y/SKILL.md" }, rules)
        .result;
    assert.equal(fenced("bb connect machine-code --json"), "1ma connect machine-code --json");
    assert.equal(
      prose("This needs a signed-in bb account (`bb account`) and bb connect."),
      "This needs a signed-in bb account (`bb account`) and bb connect.",
    );
    assert.equal(
      prose("Pair it with `npx -p bb-app@latest bb connect --code <code>`."),
      "Pair it with `npx -p bb-app@latest bb connect --code <code>`.",
    );
  });

  test("the bin of the bb-app npm package stays bb", () => {
    assert.equal(
      prose("npx -y --package bb-app bb server install-machine-service"),
      "npx -y --package bb-app bb server install-machine-service",
    );
    assert.equal(
      prose("Build it with `npx bb plugin build`."),
      "Build it with `npx bb plugin build`.",
    );
    assert.equal(
      prose("Start bb with `npx bb-app start` or run bb plugin build."),
      "Start 1ma with `npx bb-app start` or run 1ma plugin build.",
    );
    assert.equal(prose("pnpm exec bb plugin build"), "pnpm exec bb plugin build");
  });
});

describe("bb cloud services and identifiers stay", () => {
  test("bb account, bb connect and their possessives", () => {
    assert.equal(
      prose("This bb is not signed in to a bb account."),
      "This 1ma is not signed in to a bb account.",
    );
    assert.equal(prose("at your bb account's domain"), "at your bb account's domain");
    assert.equal(prose("Sign in to bb Connect…"), "Sign in to bb Connect…");
    assert.equal(
      prose("- **Sign in to bb Connect…** appears in bb Desktop"),
      "- **Sign in to bb Connect…** appears in 1ma Desktop",
    );
    assert.equal(
      prose("sign in to your bb\n            account"),
      "sign in to your bb\n            account",
    );
  });

  test("protocol markers, paths, ids, manifest keys and code inside strings", () => {
    assert.equal(
      prose("[bb message from thread:thr_1] hello"),
      "[bb message from thread:thr_1] hello",
    );
    assert.equal(
      prose("theme bb/endless-theme and bb:nord:light"),
      "theme bb/endless-theme and bb:nord:light",
    );
    assert.equal(
      prose('package.json has no "bb.server" entry'),
      'package.json has no "bb.server" entry',
    );
    assert.equal(
      prose('has no "bb": { "app": "./app.tsx" } field'),
      'has no "bb": { "app": "./app.tsx" } field',
    );
    assert.equal(prose("(async (bb) => { install(bb, x) })"), "(async (bb) => { install(bb, x) })");
  });

  test("code inside strings stays", () => {
    assert.equal(
      prose("bb === null ? missingPageValue.read : 1"),
      "bb === null ? missingPageValue.read : 1",
    );
    assert.equal(
      prose("const bb = window.bridge; return bb;"),
      "const bb = window.bridge; return bb;",
    );
    assert.equal(prose("ready = bb && bb.ready"), "ready = bb && bb.ready");
    assert.equal(prose('plugin "x" requires bb >=99.0.0'), 'plugin "x" requires 1ma >=99.0.0');
    assert.equal(prose("Done! bb will restart now"), "Done! 1ma will restart now");
    assert.equal(prose("let bb run it while you rest"), "let 1ma run it while you rest");
    assert.equal(prose("Create a new bb skill that"), "Create a new 1ma skill that");
    assert.equal(prose("const bb = new BBSdk({ baseUrl })"), "const bb = new BBSdk({ baseUrl })");
    assert.equal(
      prose("$power = Add-Type -Name KeepAwake -Namespace Bb -PassThru"),
      "$power = Add-Type -Name KeepAwake -Namespace Bb -PassThru",
    );
  });

  test("substitutions in a template are arguments only on a command line", () => {
    const at = "\uE000";
    assert.deepEqual(kinds(`  bb tasks ${at} ${at}`), ["command"]);
    assert.equal(prose(`  bb tasks ${at} ${at}`), `  1ma tasks ${at} ${at}`);
    assert.deepEqual(kinds(`Edit the bb plugin ${at} at ${at}.`), ["product"]);
    assert.equal(
      prose(`Edit the bb plugin ${at} at ${at}.`),
      `Edit the 1ma plugin ${at} at ${at}.`,
    );
    assert.equal(prose(`- Linked bb project: ${at}`), `- Linked 1ma project: ${at}`);
    assert.equal(
      prose(`BB ${at} components vendored from the BB app`),
      `1ma ${at} components vendored from the 1ma app`,
    );
  });

  test("a single word outside visible labels is an identifier", () => {
    assert.equal(rebrandString("bb", { kind: "value" }, rules).result, "bb");
    assert.equal(rebrandString("bb", { kind: "jsx-attribute", name: "alt" }, rules).result, "1ma");
    assert.equal(rebrandString("bb", { kind: "property", name: "title" }, rules).result, "1ma");
  });

  test("overrides apply inside longer texts and win over the rules", () => {
    const override = { ...rules, keep: [{ text: "Moved to bb git " }] };
    assert.equal(
      rebrandString("Moved to bb git ", { kind: "value" }, override).result,
      "Moved to bb git ",
    );
    assert.equal(
      rebrandString("\n  BB Official\n", { kind: "jsx-text" }, rules).result,
      "\n  1ma\n",
    );
    assert.equal(
      rebrandString("Reviewed by BB Community; bb shows it", { kind: "value" }, rules).result,
      "Reviewed by bb Community; 1ma shows it",
    );
  });
});

describe("rebrandTree edits only string contents", () => {
  const root = mkdtempSync(path.join(tmpdir(), "rebrand-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write(
    "apps/app/src/view.tsx",
    [
      'import { x } from "@bb/domain";',
      'const escaped = "line one\\nbb restores it";',
      "const template = `Open ${name} in bb or run bb thread list`;",
      "const tick = `The \\`read\\` tool takes \\`${name}\\`, which inspects bb`;",
      "const author = `${skill} is BB Official`;",
      'const publisher = "BB Official";',
      "export const Gone = () => <p>Relaunch bb to finish updating</p>;",
      "export const Long = () => <p>Your data is saved first. If it fails to start,\n        bb restores the last version.</p>;",
      'const window = "bb"; const id = "bb";',
      'export const View = () => <p title="bb">Reload bb now</p>;',
      'const key = { "bb": 1 }[name];',
      "",
    ].join("\n"),
  );
  write(
    "plugins/demo/PLUGIN_OVERVIEW.md",
    "Run bb threads here.\n\n```\nconst x = bb.cli;\nbb thread list --json\n```\n",
  );
  write(
    "plugins/demo/package.json",
    `${JSON.stringify({ name: "bb-plugin-demo", description: "Run bb threads.", bb: { name: "Demo", description: "Run bb threads." } }, null, 2)}\n`,
  );
  write("apps/web/src/site.ts", 'export const site = "Welcome to bb today";\n');
  write("apps/cli/src/restart.ts", 'export const restart = "Restart bb when it updates";\n');
  write(
    "apps/app/src/view.test.tsx",
    [
      'expect(screen.getByText("Reload bb now")).toBeTruthy();',
      'expect(log).toContain("first, then Reload bb now please");',
      "const input = \"bb thread message thr_x 'Reload bb'\";",
      'Reflect.deleteProperty(window, "bb");',
      'expect(screen.getByRole("button", { name: /Relaunch bb to finish updating/ })).toBeTruthy();',
      'expect(text).toContain("If it fails to start, bb restores");',
      'expect(log).toContain("Restart bb when it updates");',
      'expect(screen.getByText("BB Official\'s GitHub avatar")).toBeTruthy();',
      'expect(screen.getByRole("heading", { name: /^BB/u })).toBeTruthy();',
      "",
    ].join("\n"),
  );
  write("apps/cli/src/help.ts", 'export const help = "Restart bb when done";\n');
  write("plugins/demo/skills/demo/SKILL.md", "Use bb carefully.\n");

  const result = rebrandTree(
    root,
    {
      ...rules,
      testReplace: [
        {
          file: "apps/app/src/view.test.tsx",
          find: "/^BB/u",
          replace: "/^1ma/u",
          reason: "test",
        },
      ],
      testKeep: [],
    },
    { write: true },
  );

  test("source literals, JSX text and labels change; code and keys do not", () => {
    const view = readFileSync(path.join(root, "apps/app/src/view.tsx"), "utf8");
    assert.match(view, /from "@bb\/domain"/);
    assert.match(view, /"line one\\n1ma restores it"/);
    assert.match(view, /in 1ma or run 1ma task list/);
    assert.match(view, /title="1ma">Reload 1ma now</);
    assert.match(view, /\{ "bb": 1 \}/);
    assert.match(view, /which inspects 1ma`/);
    assert.match(view, /\$\{skill\} is from 1ma`/);
    assert.match(view, /const window = "bb"; const id = "bb";/);
  });

  test("markdown outside code fences and the bb manifest section change", () => {
    const overview = readFileSync(path.join(root, "plugins/demo/PLUGIN_OVERVIEW.md"), "utf8");
    assert.equal(
      overview,
      "Run 1ma tasks here.\n\n```\nconst x = bb.cli;\n1ma task list --json\n```\n",
    );
    const manifest = JSON.parse(readFileSync(path.join(root, "plugins/demo/package.json"), "utf8"));
    assert.equal(manifest.bb.description, "Run 1ma tasks.");
    assert.equal(manifest.description, "Run bb threads.");
  });

  test("tests follow the source strings and keep their own inputs", () => {
    const spec = readFileSync(path.join(root, "apps/app/src/view.test.tsx"), "utf8");
    assert.match(spec, /getByText\("Reload 1ma now"\)/);
    assert.match(spec, /toContain\("first, then Reload 1ma now please"\)/);
    assert.match(spec, /"1ma thread message thr_x 'Reload bb'"/);
    assert.match(spec, /deleteProperty\(window, "bb"\)/);
    assert.match(spec, /name: \/Relaunch 1ma to finish updating\//);
    assert.match(spec, /toContain\("If it fails to start, 1ma restores"\)/);
    assert.match(spec, /toContain\("Restart 1ma when it updates"\)/);
    assert.match(spec, /getByText\("1ma's GitHub avatar"\)/);
    assert.match(spec, /name: \/\^1ma\/u/);
  });

  test("the CLI and skills follow the product", () => {
    assert.match(
      readFileSync(path.join(root, "apps/cli/src/help.ts"), "utf8"),
      /Restart 1ma when done/,
    );
    assert.equal(
      readFileSync(path.join(root, "plugins/demo/skills/demo/SKILL.md"), "utf8"),
      "Use 1ma carefully.\n",
    );
  });

  test("code that 1ma does not ship stays as bb wrote it", () => {
    assert.match(
      readFileSync(path.join(root, "apps/web/src/site.ts"), "utf8"),
      /Welcome to bb today/,
    );
    assert.ok(![...result.inventory.keys()].some((key) => key.includes("Welcome")));
  });

  test("the inventory lists each text with its result and diffs line by line", () => {
    const text = formatInventory(result.inventory);
    assert.match(text, /\["Reload bb now","Reload 1ma now"\]/);
    const { added, removed } = diffInventory(text, text.replace("Reload 1ma now", "Reload bb now"));
    assert.equal(added.length, 1);
    assert.equal(removed.length, 1);
  });
});

const manifest = (name, dependencies = {}) =>
  `${JSON.stringify({ name, dependencies }, null, 2)}\n`;

describe("tests follow only the sources they can reach", () => {
  const root = mkdtempSync(path.join(tmpdir(), "rebrand-scope-"));
  after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  };
  write(
    "apps/app/package.json",
    manifest("@bb/app", { "@bb/shared": "workspace:*", "bb-plugin-bb-guide": "workspace:*" }),
  );
  write(
    "apps/app/src/update.tsx",
    [
      "export const updating = (v) => `Updating bb to ${v}`;",
      "export const Reach = () => <h1>Could not reach this bb server</h1>;",
      "export const requires = (r, v) => `requires bb ${r}, this is ${v}`;",
      'export const remove = (id) => `Remove "${id}" from bb and delete its settings?`;',
      'export const Region = () => <section aria-label="bb">x</section>;',
      'export const official = "BB Official";',
      'export const open = "Open bb settings.";',
      'export const start = "Ready to start using bb";',
      'export const relaunch = "Relaunch bb to finish updating";',
      'export const marker = "Written by bb: runs the bb command of the bb installed on this computer.";',
      'export const Card = () => <section aria-label="bb update">x</section>;',
      'export const hint = "bb updates app apply --when-idle asked for this update";',
      "",
    ].join("\n"),
  );
  write(
    "apps/app/src/update.test.tsx",
    [
      'expect(screen.getByText("Updating bb to 1.2.0")).toBeTruthy();',
      'expect(title).toBe("Could not reach this bb server");',
      'expect(text).toContain("Requires bb >= 0.15.");',
      'expect(screen.getByText(/Remove "github" from bb/)).toBeTruthy();',
      'screen.getByRole("region", { name: "bb" });',
      'const project = { name: "bb" };',
      'navigate("/plugins?source=publisher%3ABB%20Official");',
      'expect(out).toContain("bb plugin update fresh");',
      'screen.getByRole("link", { name: "Open bb settings" });',
      'expect(message).toBe("This bb server moved to desk.");',
      'expect(prompt).toBe("Create a new bb plugin that ");',
      'expect(row.textContent).toContain("Updating bb");',
      'expect(screen.queryByRole("button", { name: /Copy the command|Relaunch bb|Download/ })).toBeNull();',
      "expect(text).toMatch(/Written by bb: runs the bb command of the bb installed on this computer\\./);",
      'const pasted = "using bb\'s Plugin Guide.";',
      'within(card).getByRole("region", { name: "bb update" });',
      "",
    ].join("\n"),
  );
  write("packages/shared/package.json", manifest("@bb/shared"));
  write(
    "packages/shared/src/move.ts",
    [
      "export const moved = (to) => `This bb server moved to ${to}.`;",
      "export const create = (x) => `Create a new bb plugin that ${x}`;",
      'export const plugin = "Updates the bb plugin update notes";',
      "",
    ].join("\n"),
  );
  write("plugins/bb-guide/package.json", manifest("bb-plugin-bb-guide"));
  write(
    "plugins/bb-guide/src/guide.ts",
    "export const guide = (x) => `Create a new bb plugin that ${x}`;\n",
  );
  write("apps/mobile/package.json", manifest("@bb/mobile"));
  write(
    "apps/mobile/src/reach.ts",
    [
      'export const reach = "Could not reach this bb server";',
      "export const updating = (v) => `Updating bb to ${v}`;",
      "",
    ].join("\n"),
  );
  write("apps/mobile/src/reach.test.ts", 'expect(reach).toBe("Could not reach this bb server");\n');
  write(
    "plugins/connect/package.json",
    manifest("bb-plugin-connect", { "@bb/shared": "workspace:*" }),
  );
  write(
    "plugins/connect/src/usage.ts",
    [
      'export const usage = "Inspect the bb server with care";',
      "export const create = (x) => `Create a new bb plugin that ${x}`;",
      "",
    ].join("\n"),
  );
  write(
    "plugins/connect/src/usage.test.ts",
    [
      'expect(label).toContain("BB Official");',
      'expect(moved).toBe("This bb server moved to desk.");',
      'expect(prompt).toBe("Create a new bb plugin that ");',
      "",
    ].join("\n"),
  );
  write("apps/server/package.json", manifest("@bb/server"));
  write(
    "apps/server/src/assets/install.sh",
    'fail_step "Could not register the bb host-daemon launch agent $label."\n',
  );
  write(
    "apps/server/src/agent.ts",
    'export const agent = "Restart the bb host-daemon launch agent";\n',
  );
  write("apps/server/src/label.ts", 'export const label = "the bb host-daemon launch agent";\n');
  write(
    "apps/server/test/install.test.ts",
    'expect(out).toContain("Could not register the bb host-daemon launch agent x.");\n',
  );

  write(
    "plugins/guide/package.json",
    `${JSON.stringify({ name: "bb-plugin-guide", bb: { name: "BB guide" } }, null, 2)}\n`,
  );
  write(
    "plugins/connect/src/surfaces.ts",
    'export const usedBy = ["Automations", "BB guide"];\nexport const intro = "Read the BB guide first";\n',
  );
  write(
    "plugins/plugin-api-docs/src/first-party-plugins.json",
    `${JSON.stringify([{ id: "guide", name: "BB guide" }], null, 2)}\n`,
  );
  write("plugins/connect/src/surfaces.test.ts", 'expect(usedBy).toContain("BB guide");\n');

  rebrandTree(
    root,
    {
      ...rules,
      testReplace: [],
      testKeep: [
        { file: "apps/app/src/update.test.tsx", text: "Open bb settings", reason: "test" },
      ],
    },
    { write: true },
  );
  const read = (file) => readFileSync(path.join(root, file), "utf8");

  test("a renamed plugin name follows its exact references everywhere", () => {
    assert.match(read("plugins/guide/package.json"), /"name": "1ma guide"/);
    const surfaces = read("plugins/connect/src/surfaces.ts");
    assert.match(surfaces, /\["Automations", "1ma guide"\]/);
    assert.match(surfaces, /"Read the BB guide first"/);
    assert.match(
      read("plugins/plugin-api-docs/src/first-party-plugins.json"),
      /"name": "1ma guide"/,
    );
    assert.match(read("plugins/connect/src/surfaces.test.ts"), /toContain\("1ma guide"\)/);
  });

  test("a test follows its package and dependencies through template values and case", () => {
    const spec = read("apps/app/src/update.test.tsx");
    assert.match(spec, /getByText\("Updating 1ma to 1\.2\.0"\)/);
    assert.match(spec, /toBe\("Could not reach this 1ma server"\)/);
    assert.match(spec, /toContain\("Requires 1ma >= 0\.15\."\)/);
    assert.match(spec, /getByText\(\/Remove "github" from 1ma\/\)/);
    assert.match(spec, /toBe\("This 1ma server moved to desk\."\)/);
    assert.match(spec, /toContain\("Updating 1ma"\)/);
  });

  test("each alternative of a regular expression follows on its own", () => {
    const spec = read("apps/app/src/update.test.tsx");
    assert.match(spec, /name: \/Copy the command\|Relaunch 1ma\|Download\/ \}/);
    assert.ok(
      spec.includes(
        "/Written by 1ma: runs the bb command of the 1ma installed on this computer\\./",
      ),
    );
  });

  test("an overlap where only the ends meet needs three words", () => {
    assert.match(read("apps/app/src/update.test.tsx"), /"using bb's Plugin Guide\."/);
  });

  test("single words and kept phrases stay; commands and encoded overrides follow", () => {
    const spec = read("apps/app/src/update.test.tsx");
    assert.match(spec, /getByRole\("region", \{ name: "bb" \}\)/);
    assert.match(spec, /const project = \{ name: "bb" \}/);
    assert.match(spec, /publisher%3A1ma"/);
    assert.match(spec, /toContain\("1ma plugin update fresh"\)/);
    assert.match(spec, /name: "Open bb settings"/);
  });

  test("a tie between renamed and kept sources follows the test's own kind", () => {
    assert.match(read("apps/app/src/update.test.tsx"), /toBe\("Create a new 1ma plugin that "\)/);
    assert.match(
      read("plugins/connect/src/usage.test.ts"),
      /toBe\("Create a new bb plugin that "\)/,
    );
  });

  test("a label the test repeats in full wins over a command line that starts the same", () => {
    assert.match(read("apps/app/src/update.tsx"), /aria-label="1ma update"/);
    assert.match(read("apps/app/src/update.tsx"), /"1ma updates app apply --when-idle asked/);
    assert.match(read("apps/app/src/update.test.tsx"), /\{ name: "1ma update" \}/);
  });

  test("code 1ma leaves alone keeps its tests, except for renamed dependencies", () => {
    assert.match(read("apps/mobile/src/reach.test.ts"), /toBe\("Could not reach this bb server"\)/);
    const cli = read("plugins/connect/src/usage.test.ts");
    assert.match(cli, /toContain\("BB Official"\)/);
    assert.match(cli, /toBe\("This 1ma server moved to desk\."\)/);
  });

  test("scripts the rebrand leaves alone keep the tests that read their output", () => {
    assert.match(
      read("apps/server/test/install.test.ts"),
      /Could not register the bb host-daemon launch agent x\./,
    );
    assert.match(read("apps/server/src/agent.ts"), /Restart the 1ma host-daemon launch agent/);
    assert.match(read("apps/server/src/label.ts"), /the 1ma host-daemon launch agent/);
  });
});

const tree = (files) => {
  const root = mkdtempSync(path.join(tmpdir(), "rebrand-guard-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
};

const label = (file) => ({ kind: "jsx-attribute", name: "aria-label", file });
const author = (file) => ({ kind: "property", name: "name", file });

describe("an override can be limited to one file or one whole literal", () => {
  const version = `npx bb ${PLACEHOLDER} changelog`;
  const scoped = {
    ...rules,
    product: [{ file: "apps/app/src/notes.tsx", text: "npx bb ${…} changelog", reason: "test" }],
    replace: [
      ...rules.replace,
      { file: "apps/server/scripts/gen.ts", text: "BB", exact: true, to: "1ma", reason: "test" },
    ],
  };

  test("product renames every bb of its text in its file, template values included", () => {
    assert.equal(
      rebrandString(version, label("apps/app/src/notes.tsx"), scoped).result,
      `npx 1ma ${PLACEHOLDER} changelog`,
    );
    assert.equal(rebrandString(version, label("apps/app/src/other.tsx"), scoped).result, version);
  });

  test("exact replaces only a literal that is the whole text", () => {
    assert.equal(rebrandString("BB", author("apps/server/scripts/gen.ts"), scoped).result, "1ma");
    assert.equal(rebrandString("BB", author("apps/server/scripts/other.ts"), scoped).result, "BB");
    assert.equal(
      rebrandString("BB Official", author("apps/server/scripts/gen.ts"), scoped).result,
      rebrandString("BB Official", author("apps/server/scripts/other.ts"), scoped).result,
    );
  });

  test("an override shorter than a phrase changes its source but never spreads into tests", () => {
    const root = tree({
      "apps/server/package.json": manifest("@bb/server"),
      "apps/server/scripts/gen.ts": 'export const author = { name: "BB" };\n',
      "apps/server/test/gen.test.ts": [
        'expect(author).toEqual({ name: "BB" });',
        'expect(file).toBe("bb.db");',
        "",
      ].join("\n"),
    });
    after(() => rmSync(root, { recursive: true, force: true }));
    rebrandTree(root, { ...scoped, product: [], testReplace: [], testKeep: [] }, { write: true });
    assert.match(readFileSync(path.join(root, "apps/server/scripts/gen.ts"), "utf8"), /"1ma"/);
    const spec = readFileSync(path.join(root, "apps/server/test/gen.test.ts"), "utf8");
    assert.match(spec, /\{ name: "BB" \}/);
    assert.match(spec, /"bb\.db"/);
  });

  test("prepare stops when a rule for one file no longer matches or names a missing file", () => {
    const files = {
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/notes.tsx":
        "export const Notes = ({ version }) => <section aria-label={`npx bb ${version} changelog`} />;\n",
    };
    const root = tree(files);
    after(() => rmSync(root, { recursive: true, force: true }));
    rebrandTree(
      root,
      { ...scoped, replace: rules.replace, testReplace: [], testKeep: [] },
      {
        write: true,
      },
    );
    assert.match(
      readFileSync(path.join(root, "apps/app/src/notes.tsx"), "utf8"),
      /aria-label=\{`npx 1ma \$\{version\} changelog`\}/,
    );
    assert.throws(
      () =>
        rebrandTree(root, {
          ...scoped,
          replace: rules.replace,
          product: [{ file: "apps/app/src/notes.tsx", text: "bb ${…} notes", reason: "test" }],
          testReplace: [],
          testKeep: [],
        }),
      /apps\/app\/src\/notes\.tsx: product rule "bb \$\{…\} notes" no longer matches/,
    );
    assert.throws(
      () => rebrandTree(root, { ...scoped, testReplace: [], testKeep: [] }),
      /a replace rule names a missing file: apps\/server\/scripts\/gen\.ts/,
    );
  });
});

describe("prepare stops when a rule for all of bb matches nothing", () => {
  const live = { text: "Open bb from any browser", to: "Open 1ma anywhere", reason: "test" };
  const gone = { text: "bb connect is turned off", to: "1ma Connect is not here", reason: "test" };
  const kept = { text: "the bb registry", reason: "test" };
  const files = {
    "apps/app/package.json": manifest("@bb/app"),
    "apps/app/src/access.tsx": 'export const title = "Open bb from any browser";\n',
  };
  const only = (more) => ({
    ...rules,
    replace: [],
    product: [],
    keep: [],
    testReplace: [],
    testKeep: [],
    ...more,
  });

  test("a text bb dropped or reworded is named, a text bb still has is not", () => {
    const root = tree(files);
    after(() => rmSync(root, { recursive: true, force: true }));
    const { unmatched } = rebrandTree(root, only({ replace: [live, gone], keep: [kept] }));
    assert.deepEqual(unmatched, [
      { kind: "replace", text: gone.text },
      { kind: "keep", text: kept.text },
    ]);
    assert.throws(
      () => requireEveryRuleMatches(unmatched),
      /match nothing in bb any more[\s\S]*replace: "bb connect is turned off"\nkeep: "the bb registry"/,
    );
  });

  test("a keep rule that decides only a test counts as matching", () => {
    const whole = { text: "Please Restart bb server now", reason: "test" };
    const inside = { text: "Restart bb server", reason: "test" };
    const root = tree({
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/hint.tsx": 'export const hint = "Please Restart bb server now";\n',
      "apps/app/src/hint.test.tsx": 'expect(hint).toContain("Restart bb server");\n',
    });
    after(() => rmSync(root, { recursive: true, force: true }));
    const { unmatched } = rebrandTree(root, only({ product: [whole], keep: [inside] }), {
      write: true,
    });
    assert.match(
      readFileSync(path.join(root, "apps/app/src/hint.tsx"), "utf8"),
      /"Please Restart 1ma server now"/,
    );
    assert.match(
      readFileSync(path.join(root, "apps/app/src/hint.test.tsx"), "utf8"),
      /"Restart bb server"/,
    );
    assert.deepEqual(unmatched, []);
    requireEveryRuleMatches(unmatched);
  });

  test("a keep rule a test does not need, because bb stays there anyway, is still named", () => {
    const whole = { text: "Run npx bb plugin update fresh for this setup", reason: "test" };
    const inside = { text: "npx bb plugin update fresh", reason: "test" };
    const files = {
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/setup.tsx":
        'export const setup = "Run npx bb plugin update fresh for this setup";\n',
      "apps/app/src/setup.test.tsx": 'expect(setup).not.toContain("npx bb plugin update fresh");\n',
    };
    const results = [[], [inside]].map((keep) => {
      const root = tree(files);
      after(() => rmSync(root, { recursive: true, force: true }));
      const { unmatched } = rebrandTree(root, only({ product: [whole], keep }), { write: true });
      const read = (file) => readFileSync(path.join(root, file), "utf8");
      return {
        unmatched,
        source: read("apps/app/src/setup.tsx"),
        test: read("apps/app/src/setup.test.tsx"),
      };
    });
    assert.match(results[1].source, /"Run npx 1ma plugin update fresh for this setup"/);
    assert.match(results[1].test, /not\.toContain\("npx bb plugin update fresh"\)/);
    assert.equal(results[1].source, results[0].source);
    assert.equal(results[1].test, results[0].test);
    assert.deepEqual(results[1].unmatched, [{ kind: "keep", text: inside.text }]);
  });

  test("a keep rule that only changes a suggestion a testReplace already settles is still named", () => {
    const whole = { text: "Please Restart bb", reason: "test" };
    const inside = { text: "Restart bb", reason: "test" };
    const reviewed = {
      file: "apps/app/src/hint.test.tsx",
      find: 'not.toContain("Restart bb soon")',
      replace: 'not.toContain("Restart 1ma soon")',
      reason: "test",
    };
    const files = {
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/hint.tsx": 'export const hint = "Please Restart bb";\n',
      "apps/app/src/hint.test.tsx": 'expect(title).not.toContain("Restart bb soon");\n',
    };
    const run = (more) => {
      const root = tree(files);
      after(() => rmSync(root, { recursive: true, force: true }));
      const { unmatched } = rebrandTree(root, only({ product: [whole], ...more }), { write: true });
      return {
        unmatched,
        test: readFileSync(path.join(root, "apps/app/src/hint.test.tsx"), "utf8"),
      };
    };
    assert.throws(() => run({}), /negative assertions[\s\S]*"Restart bb soon" stays as is/);
    const settled = run({ testReplace: [reviewed] });
    const both = run({ testReplace: [reviewed], keep: [inside] });
    assert.match(both.test, /not\.toContain\("Restart 1ma soon"\)/);
    assert.equal(both.test, settled.test);
    assert.deepEqual(both.unmatched, [{ kind: "keep", text: inside.text }]);
    const alone = run({ keep: [inside] });
    assert.match(alone.test, /not\.toContain\("Restart bb soon"\)/);
    assert.deepEqual(alone.unmatched, []);
  });

  const whole = { text: "Please Restart bb", reason: "test" };
  const inside = { text: "Restart bb", reason: "test" };
  const file = "apps/app/src/hint.test.tsx";
  const run = (test, more) => {
    const root = tree({
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/hint.tsx": 'export const hint = "Please Restart bb";\n',
      [file]: test,
    });
    after(() => rmSync(root, { recursive: true, force: true }));
    const { unmatched } = rebrandTree(root, only({ product: [whole], ...more }), { write: true });
    return { unmatched, test: readFileSync(path.join(root, file), "utf8") };
  };
  const twice =
    'expect(first).not.toContain("Restart bb soon");\nexpect(second).not.toContain("Restart bb soon");\n';
  const first = {
    file,
    find: 'expect(first).not.toContain("Restart bb soon")',
    replace: 'expect(first).not.toContain("Restart 1ma soon")',
    reason: "test",
  };
  const commented = '// Restart bb soon\nexpect(title).not.toContain("Restart bb soon");\n';
  const comment = {
    file,
    find: "// Restart bb soon",
    replace: "// Restart 1ma soon",
    reason: "test",
  };
  const pattern = "expect(screen.queryByText(/Restart bb soon|Continue/u)).toBeNull();\n";
  const diagnostic = /negative assertions[\s\S]*"Restart bb soon" stays as is/;

  test("the same text in a second assertion is still named", () => {
    assert.throws(() => run(twice, { testReplace: [first] }), diagnostic);
  });

  test("a keep rule the second assertion needs counts as matching", () => {
    const { unmatched, test } = run(twice, { testReplace: [first], keep: [inside] });
    assert.deepEqual(unmatched, []);
    requireEveryRuleMatches(unmatched);
    assert.match(test, /expect\(first\)\.not\.toContain\("Restart 1ma soon"\)/);
    assert.match(test, /expect\(second\)\.not\.toContain\("Restart bb soon"\)/);
  });

  test("a comment with the same text settles no assertion", () => {
    assert.throws(() => run(commented, { testReplace: [comment] }), diagnostic);
  });

  test("a keep rule an assertion below a changed comment needs counts as matching", () => {
    const { unmatched, test } = run(commented, { testReplace: [comment], keep: [inside] });
    assert.deepEqual(unmatched, []);
    assert.match(
      test,
      /\/\/ Restart 1ma soon\nexpect\(title\)\.not\.toContain\("Restart bb soon"\)/,
    );
  });

  test("a rule that changes another alternative of a pattern leaves its bb named", () => {
    const other = {
      file,
      find: "/Restart bb soon|Continue/u",
      replace: "/Restart bb soon|Proceed/u",
      reason: "test",
    };
    assert.throws(
      () => run(pattern, { testReplace: [other] }),
      /negative assertions[\s\S]*"Restart bb soon\|Proceed" stays as is/,
    );
  });

  test("a rule shorter than a pattern settles the alternative it changes", () => {
    const branch = {
      file,
      find: "/Restart bb soon",
      replace: "/Restart 1ma soon",
      reason: "test",
    };
    const { test } = run(pattern, { testReplace: [branch] });
    assert.match(test, /queryByText\(\/Restart 1ma soon\|Continue\/u\)/);
  });

  test("the mention is found behind an escape and after an earlier rule", () => {
    const escaped = 'expect(title).not.toContain("\\u0022Restart bb\\u0022 soon");\n';
    const quoted = { text: 'Please "Restart bb"', reason: "test" };
    const mention = {
      file,
      find: "\\u0022Restart bb",
      replace: "\\u0022Restart 1ma",
      reason: "test",
    };
    const longer = {
      file,
      find: "expect(title)",
      replace: "expect(screen.getByRole(title))",
      reason: "test",
    };
    const runQuoted = (testReplace) => {
      const root = tree({
        "apps/app/package.json": manifest("@bb/app"),
        "apps/app/src/hint.tsx": "export const hint = 'Please \"Restart bb\"';\n",
        [file]: escaped,
      });
      after(() => rmSync(root, { recursive: true, force: true }));
      rebrandTree(root, only({ product: [quoted], testReplace }), { write: true });
      return readFileSync(path.join(root, file), "utf8");
    };
    assert.throws(
      () => runQuoted([]),
      /negative assertions[\s\S]*"\\"Restart bb\\" soon" stays as is/,
    );
    assert.match(runQuoted([mention]), /"\\u0022Restart 1ma\\u0022 soon"/);
    assert.match(
      runQuoted([longer, mention]),
      /expect\(screen\.getByRole\(title\)\)\.not\.toContain\("\\u0022Restart 1ma\\u0022 soon"\)/,
    );
  });

  const rule = (find, replace) => ({ file, find, replace, reason: "test" });
  const call = 'expect(title).not.toContain("Restart bb soon")';
  const plain = `${call};\n`;

  test("a later rule keeps the place of text a wide rule leaves alone", () => {
    const wide = rule(call, 'expect(screen.getByRole(title)).not.toContain("Restart bb soon")');
    const narrow = rule("screen.getByRole", "screen.getByLabelText");
    assert.throws(() => run(plain, { testReplace: [wide, narrow] }), diagnostic);
    const { unmatched, test } = run(plain, { testReplace: [wide, narrow], keep: [inside] });
    assert.deepEqual(unmatched, []);
    requireEveryRuleMatches(unmatched);
    assert.match(
      test,
      /expect\(screen\.getByLabelText\(title\)\)\.not\.toContain\("Restart bb soon"\)/,
    );
  });

  test("a rule that changes both sides of a mention in one match leaves it named", () => {
    const around = rule(call, 'expect(screen.getByRole(title)).not.toContain("Restart bb later")');
    assert.throws(
      () => run(plain, { testReplace: [around] }),
      /negative assertions[\s\S]*"Restart bb later" stays as is/,
    );
  });

  test("a rule that writes what it finds settles nothing", () => {
    assert.throws(() => run(plain, { testReplace: [rule("b", "b")] }), diagnostic);
  });

  test("an insertion next to a mention that a later rule takes back leaves it named", () => {
    for (const insert of [rule("bb", "!bb"), rule("bb", "bb!")])
      assert.throws(() => run(plain, { testReplace: [insert, rule("!", "")] }), diagnostic);
  });

  test("a mention a later rule names bb again is named, one that ends as 1ma is not", () => {
    assert.throws(
      () => run(plain, { testReplace: [rule("bb", "1ma"), rule("1ma", "bb")] }),
      diagnostic,
    );
    const { test } = run(plain, { testReplace: [rule("bb", "bx"), rule("bx", "1ma")] });
    assert.match(test, /not\.toContain\("Restart 1ma soon"\)/);
  });

  test("a line continuation after a mention is not part of it", () => {
    const continued = 'expect(title).not.toContain("Restart bb\\\n soon");\n';
    assert.throws(() => run(continued, { testReplace: [rule("\\\n", "")] }), diagnostic);
    const { test } = run(continued, { testReplace: [rule("Restart bb", "Restart 1ma")] });
    assert.match(test, /not\.toContain\("Restart 1ma\\\n soon"\)/);
  });

  test("find and replace are literal text", () => {
    assert.match(run(plain, { testReplace: [rule("bb", "$&")] }).test, /"Restart \$& soon"/);
    const { test } = run(`// TOKEN\n${plain}`, {
      testReplace: [rule("TOKEN", "$$$$ $` $'"), rule("bb", "1ma")],
    });
    assert.equal(test, '// $$$$ $` $\'\nexpect(title).not.toContain("Restart 1ma soon");\n');
  });

  test("a rule with an empty find is refused", () => {
    assert.throws(
      () => run(plain, { testReplace: [rule("", "x")] }),
      /apps\/app\/src\/hint\.test\.tsx: a testReplace rule has an empty find/,
    );
  });

  test("a rule that matches twice rewrites both and settles the mention", () => {
    const { test } = run(`const shown = "Restart bb soon";\n${plain}`, {
      testReplace: [rule("bb soon", "1ma soon")],
    });
    assert.equal(
      test,
      'const shown = "Restart 1ma soon";\nexpect(title).not.toContain("Restart 1ma soon");\n',
    );
  });

  const removed = rule("bb", "");
  const restored = rule("Restart  soon", "Restart bb soon");

  test("a mention a rule takes out and a later rule puts back is named", () => {
    assert.throws(() => run(plain, { testReplace: [removed, restored] }), diagnostic);
    assert.throws(
      () =>
        run(plain, { testReplace: [rule("bb", "b"), rule("Restart b soon", "Restart bb soon")] }),
      diagnostic,
    );
  });

  test("a keep rule a mention put back by a later rule needs counts as matching", () => {
    const { unmatched, test } = run(plain, { testReplace: [removed, restored], keep: [inside] });
    assert.deepEqual(unmatched, []);
    requireEveryRuleMatches(unmatched);
    assert.match(test, /not\.toContain\("Restart bb soon"\)/);
  });

  test("a mention taken out or put back as 1ma is settled, a changed neighbour is not", () => {
    assert.match(
      run(plain, { testReplace: [removed] }).test,
      /not\.toContain\("Restart {2}soon"\)/,
    );
    const renamed = rule("Restart  soon", "Restart 1ma soon");
    assert.match(
      run(plain, { testReplace: [removed, renamed] }).test,
      /not\.toContain\("Restart 1ma soon"\)/,
    );
    assert.throws(
      () => run(plain, { testReplace: [rule(" soon", " later")] }),
      /negative assertions[\s\S]*"Restart bb later" stays as is/,
    );
  });

  test("a rule that only spells the same text another way settles nothing", () => {
    for (const spelling of ["\\x62b", "\\u0062b", "b\\\nb"]) {
      const escaped = `// bb\nexpect(title).not.toContain("Restart ${spelling} soon");\n`;
      assert.throws(() => run(escaped, {}), diagnostic);
      assert.throws(() => run(escaped, { testReplace: [rule(spelling, "bb")] }), diagnostic);
      assert.match(
        run(escaped, { testReplace: [rule(spelling, "1ma")] }).test,
        /not\.toContain\("Restart 1ma soon"\)/,
      );
    }
  });

  test("a keep rule inside a longer rule that no test quotes is still named", () => {
    const whole = { text: "Please Restart bb server now", reason: "test" };
    const inside = { text: "Restart bb server", reason: "test" };
    const root = tree({
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/hint.tsx": 'export const hint = "Please Restart bb server now";\n',
      "apps/app/src/hint.test.tsx": "expect(hint).toBeTruthy();\n",
    });
    after(() => rmSync(root, { recursive: true, force: true }));
    const { unmatched } = rebrandTree(root, only({ product: [whole], keep: [inside] }));
    assert.deepEqual(unmatched, [{ kind: "keep", text: inside.text }]);
  });

  const opening = { text: "Open bb", to: "Open 1ma", reason: "test" };
  const access = (literal) => {
    const root = tree({
      "apps/app/package.json": manifest("@bb/app"),
      "apps/app/src/access.tsx": `export const title = "${literal}";\n`,
    });
    after(() => rmSync(root, { recursive: true, force: true }));
    return root;
  };

  test("an override that ends before a line continuation leaves the continuation", () => {
    const root = access("Open bb\\\n from any browser");
    rebrandTree(root, only({ replace: [opening] }), { write: true });
    assert.equal(
      readFileSync(path.join(root, "apps/app/src/access.tsx"), "utf8"),
      'export const title = "Open 1ma\\\n from any browser";\n',
    );
  });

  test("an override over an escape is refused", () => {
    const root = access("Open\\x20bb from any browser");
    assert.throws(
      () => rebrandTree(root, only({ replace: [opening] })),
      /apps\/app\/src\/access\.tsx: an override covers escaped text/,
    );
  });

  const rebranded = (file, text) => {
    const root = tree({ "apps/app/package.json": manifest("@bb/app"), [file]: text });
    after(() => rmSync(root, { recursive: true, force: true }));
    rebrandTree(root, only({ replace: [opening] }), { write: true });
    return readFileSync(path.join(root, file), "utf8");
  };

  test("an override after an octal escape keeps the escape", () => {
    assert.equal(
      rebranded("apps/app/src/access.js", 'const title = "\\40Open bb from any browser";\n'),
      'const title = "\\40Open 1ma from any browser";\n',
    );
  });

  test("an override after a line break in a template keeps the line break", () => {
    for (const lineBreak of ["\r\n", "\r"])
      for (const template of [
        `\`hi${lineBreak}Open bb from any browser\``,
        `\`hi${lineBreak}Open bb from \${place}\``,
      ])
        assert.equal(
          rebranded("apps/app/src/access.tsx", `export const title = ${template};\n`),
          `export const title = ${template.replace("Open bb", "Open 1ma")};\n`,
        );
  });

  test("an override after an escape a tagged template keeps as written keeps it", () => {
    assert.equal(
      rebranded(
        "apps/app/src/access.tsx",
        "export const title = tag`\\101 Open bb from any browser`;\n",
      ),
      "export const title = tag`\\101 Open 1ma from any browser`;\n",
    );
  });

  test("a literal spelled in a way the rebrand cannot map is refused", () => {
    assert.throws(
      () =>
        rebranded(
          "apps/app/src/access.tsx",
          'export const title = "\\u{}Open bb from any browser";\n',
        ),
      /apps\/app\/src\/access\.tsx: cannot map the literal at 22/,
    );
  });

  test("rules that all match pass", () => {
    const root = tree(files);
    after(() => rmSync(root, { recursive: true, force: true }));
    const { unmatched } = rebrandTree(root, only({ replace: [live] }));
    assert.deepEqual(unmatched, []);
    requireEveryRuleMatches(unmatched);
  });
});

describe("a test of a package the rebrand leaves alone", () => {
  const files = (asserted) => ({
    "packages/shared/package.json": manifest("@bb/shared"),
    "packages/shared/src/title.ts": 'export const title = "Restart bb server";\n',
    "apps/mobile/package.json": manifest("@bb/mobile", { "@bb/shared": "workspace:*" }),
    "apps/mobile/src/hint.ts": 'export const hint = "Restart bb server for upstream testing";\n',
    "apps/mobile/src/hint.test.ts": `expect(hint).toContain(${JSON.stringify(asserted)});\n`,
  });
  const run = (asserted) => {
    const root = tree(files(asserted));
    after(() => rmSync(root, { recursive: true, force: true }));
    rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
    return (file) => readFileSync(path.join(root, file), "utf8");
  };

  test("follows its own package for three words, though a renamed text reads the same in full", () => {
    const read = run("Restart bb server");
    assert.match(read("packages/shared/src/title.ts"), /"Restart 1ma server"/);
    assert.match(read("apps/mobile/src/hint.ts"), /"Restart bb server for upstream testing"/);
    assert.match(read("apps/mobile/src/hint.test.ts"), /"Restart bb server"/);
  });

  test("a negative assertion that repeats a renamed dependency's label in full needs a reviewed rule", () => {
    const negative = {
      ...files("Restart bb server"),
      "apps/mobile/src/hint.test.ts": 'expect(title).not.toContain("Restart bb server");\n',
    };
    const root = tree(negative);
    after(() => rmSync(root, { recursive: true, force: true }));
    assert.throws(
      () => rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }),
      /negative assertions[\s\S]*"Restart bb server" stays as is, but a renamed source suggests "Restart 1ma server"/,
    );
    const keep = {
      file: "apps/mobile/src/hint.test.ts",
      text: "Restart bb server",
      reason: "test",
    };
    rebrandTree(root, { ...rules, testReplace: [], testKeep: [keep] }, { write: true });
    assert.match(
      readFileSync(path.join(root, "apps/mobile/src/hint.test.ts"), "utf8"),
      /not\.toContain\("Restart bb server"\)/,
    );
  });
});

describe("prepare stops where a test could pass without testing anything", () => {
  const source = {
    "apps/app/package.json": manifest("@bb/app", { "bb-plugin-connect": "workspace:*" }),
    "apps/app/src/update.tsx": 'export const label = "Download the update and restart bb";\n',
    "plugins/connect/package.json": manifest("bb-plugin-connect"),
    "plugins/connect/src/guide.ts": 'export const tip = "Restart bb when it updates";\n',
  };
  const negative = 'expect(alert).not.toContain("Restart bb");\n';
  const rule = {
    file: "apps/app/src/update.test.tsx",
    find: 'not.toContain("Restart bb")',
    replace: 'not.toContain("Restart 1ma")',
    reason: "test",
  };

  test("a negative assertion that a renamed source could reach needs a reviewed rule", () => {
    const root = tree({ ...source, "apps/app/src/update.test.tsx": negative });
    after(() => rmSync(root, { recursive: true, force: true }));
    assert.throws(
      () => rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }),
      /negative assertions[\s\S]*"Restart bb"/,
    );
    rebrandTree(root, { ...rules, testReplace: [rule], testKeep: [] }, { write: true });
    assert.match(
      readFileSync(path.join(root, "apps/app/src/update.test.tsx"), "utf8"),
      /not\.toContain\("Restart 1ma"\)/,
    );
  });

  test("a test rule fails once its file no longer has the text", () => {
    const root = tree({ ...source, "apps/app/src/update.test.tsx": "expect(1).toBe(1);\n" });
    after(() => rmSync(root, { recursive: true, force: true }));
    assert.throws(
      () =>
        rebrandTree(root, {
          ...rules,
          testReplace: [],
          testKeep: [
            { file: "apps/app/src/update.test.tsx", text: "Open bb settings", reason: "test" },
          ],
        }),
      /testKeep "Open bb settings" no longer matches/,
    );
  });
});

describe("agent texts and renamed skills", () => {
  const root = tree({
    "plugins/bb-guide/package.json": `${JSON.stringify({ name: "bb-plugin-bb-guide", scripts: { docs: "node x.mjs skills/bb-plugin-authoring/references" } })}\n`,
    "plugins/bb-guide/skills/bb-cli/SKILL.md": [
      "---",
      "name: bb-cli",
      "description: Inspect bb state with the bb CLI.",
      "---",
      "Run `bb thread list` and read `bb.server`; see the bb-plugin-authoring skill.",
      "",
      "```bash",
      "bb status --json",
      "const x = await bb.cli(args);",
      "npx --package bb-app bb server install-machine-service",
      "```",
      "",
    ].join("\n"),
    "plugins/bb-guide/skills/bb-cli/references/commands.md": "bb thread tell <id> answers.\n",
    "plugins/bb-guide/skills/bb-plugin-authoring/SKILL.md": "name: bb-plugin-authoring\n",
    "plugins/theme-preview/skills/bb-theme-authoring/SKILL.md": "name: bb-theme-authoring\n",
    "packages/templates/package.json": manifest("@bb/templates"),
    "packages/templates/src/templates/bb-guide-threads.md": "Use bb thread spawn for a child.\n",
    "packages/templates/README.md": "Run bb thread spawn here.\n",
    "apps/server/package.json": manifest("@bb/server"),
    "apps/server/src/skills.ts": [
      'export const sentinel = path.join("bb-cli", "SKILL.md");',
      'export const names = ["bb-cli"];',
      'export const reexec = "./bb-cli-reexec.js";',
      'export const plugin = "bb-global-skills";',
      'export const seed = "bb-global-skills-v1";',
      'export const header = "x-bb-cli";',
      "",
    ].join("\n"),
    "turbo.json": [
      "{",
      "  // The bb-plugin-authoring skill's API indexes",
      '  "outputs": ["skills/bb-plugin-authoring/references/*-api-index.md"],',
      '  "inputs": ["$TURBO_ROOT$/plugins/bb-guide/skills/bb-cli/**", "bb-cli-reexec.js"]',
      "}",
      "",
    ].join("\n"),
    ".gitignore":
      "/plugins/bb-guide/skills/bb-plugin-authoring/references/*-api-index.md\n/bb-clipboard/\n",
    "apps/server/test/skills.test.ts": [
      'expect(command).toBe("/bb-global-skills:bb-cli");',
      'expect(names).toEqual(["bb-cli"]);',
      'expect(reexec).toBe("./bb-cli-reexec.js");',
      "",
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  const moving = {
    ...rules,
    renames: loaded.renames,
    renameFiles: loaded.renameFiles,
    testReplace: [],
    testKeep: [],
  };
  const result = rebrandTree(root, moving, { write: true });
  const read = (file) => readFileSync(path.join(root, file), "utf8");

  test("skills, their references and guide chapters are renamed; fenced lines only as commands", () => {
    assert.equal(
      read("plugins/bb-guide/skills/1ma-cli/SKILL.md"),
      [
        "---",
        "name: 1ma-cli",
        "description: Inspect 1ma state with the 1ma CLI.",
        "---",
        "Run `1ma task list` and read `bb.server`; see the 1ma-plugin-authoring skill.",
        "",
        "```bash",
        "1ma status --json",
        "const x = await bb.cli(args);",
        "npx --package bb-app bb server install-machine-service",
        "```",
        "",
      ].join("\n"),
    );
    assert.equal(
      read("plugins/bb-guide/skills/1ma-cli/references/commands.md"),
      "1ma task tell <id> answers.\n",
    );
    assert.equal(
      read("packages/templates/src/templates/bb-guide-threads.md"),
      "Use 1ma task spawn for a child.\n",
    );
    assert.equal(read("packages/templates/README.md"), "Run bb thread spawn here.\n");
  });

  test("skill folders move and every whole skill name follows", () => {
    assert.equal(
      read("plugins/bb-guide/skills/1ma-plugin-authoring/SKILL.md"),
      "name: 1ma-plugin-authoring\n",
    );
    assert.throws(() => read("plugins/bb-guide/skills/bb-cli/SKILL.md"), /ENOENT/);
    assert.ok(result.changed.includes("plugins/bb-guide/skills/bb-cli"));
    assert.ok(result.changed.includes("plugins/bb-guide/skills/1ma-cli"));
    assert.match(
      read("plugins/bb-guide/package.json"),
      /"node x\.mjs skills\/1ma-plugin-authoring\/references"/,
    );
    const source = read("apps/server/src/skills.ts");
    assert.match(source, /path\.join\("1ma-cli", "SKILL\.md"\)/);
    assert.match(source, /\["1ma-cli"\]/);
    assert.match(source, /"\.\/bb-cli-reexec\.js"/);
    assert.match(source, /plugin = "1ma-skills"/);
    assert.match(source, /"bb-global-skills-v1"/);
    assert.match(source, /"x-bb-cli"/);
    const spec = read("apps/server/test/skills.test.ts");
    assert.match(spec, /toBe\("\/1ma-skills:1ma-cli"\)/);
    assert.match(spec, /toEqual\(\["1ma-cli"\]\)/);
    assert.match(spec, /toBe\("\.\/bb-cli-reexec\.js"\)/);
  });

  test("build files outside the package folders follow the moved folders", () => {
    assert.equal(
      read("turbo.json"),
      [
        "{",
        "  // The 1ma-plugin-authoring skill's API indexes",
        '  "outputs": ["skills/1ma-plugin-authoring/references/*-api-index.md"],',
        '  "inputs": ["$TURBO_ROOT$/plugins/bb-guide/skills/1ma-cli/**", "bb-cli-reexec.js"]',
        "}",
        "",
      ].join("\n"),
    );
    assert.equal(
      read(".gitignore"),
      "/plugins/bb-guide/skills/1ma-plugin-authoring/references/*-api-index.md\n/bb-clipboard/\n",
    );
    assert.ok(result.changed.includes("turbo.json"));
  });

  test("a build file that is gone or names no renamed name stops the preparation", () => {
    const bare = tree({ "apps/app/package.json": manifest("@bb/app"), "turbo.json": "{}\n" });
    after(() => rmSync(bare, { recursive: true, force: true }));
    assert.throws(
      () =>
        rebrandTree(bare, { ...rules, testReplace: [], testKeep: [], renameFiles: ["turbo.json"] }),
      /turbo\.json names no renamed name/,
    );
    assert.throws(
      () =>
        rebrandTree(bare, { ...rules, testReplace: [], testKeep: [], renameFiles: [".gitignore"] }),
      /a renameFiles entry names a missing file: \.gitignore/,
    );
  });

  test("a rename whose folder bb no longer has stops the preparation", () => {
    const gone = tree({ "apps/app/package.json": manifest("@bb/app") });
    after(() => rmSync(gone, { recursive: true, force: true }));
    assert.throws(
      () => rebrandTree(gone, moving),
      /a rename names a missing directory: plugins\/bb-guide\/skills\/bb-cli/,
    );
  });
});

describe("a code span that goes on past the end of a markdown line", () => {
  const root = tree({
    "plugins/demo/package.json": manifest("bb-plugin-demo"),
    "plugins/demo/PLUGIN_OVERVIEW.md": [
      "Run `bb thread",
      "list --json` when bb restarts.",
      "Pair it with `await",
      "bb.sdk.files` in bb plugins.",
      "",
      "A stray ` stays text",
      "",
      "until bb restarts.",
      "",
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("ends at its closing backtick on a later line, and a paragraph ends it", () => {
    rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
    assert.equal(
      readFileSync(path.join(root, "plugins/demo/PLUGIN_OVERVIEW.md"), "utf8"),
      [
        "Run `1ma task",
        "list --json` when 1ma restarts.",
        "Pair it with `await",
        "bb.sdk.files` in 1ma plugins.",
        "",
        "A stray ` stays text",
        "",
        "until 1ma restarts.",
        "",
      ].join("\n"),
    );
  });
});

describe("tests follow the commands the CLI prints", () => {
  const root = tree({
    "apps/cli/src/commands/task.ts": 'program.command("task");',

    "packages/plugin-sdk/package.json": manifest("@get-bb/plugin-sdk"),
    "packages/plugin-sdk/src/help.ts": [
      "export const line = (name, path) => `bb ${name} ${path}`;",
      "export const heading = (name, summary) => `## bb ${name} — ${summary}`;",
      "",
    ].join("\n"),
    "packages/plugin-sdk/src/help.test.ts": [
      'expect(out).toContain("Usage:\\n  bb memory catalog");',
      'expect(out).toContain("bb thread tell|message <id>");',
      "expect(out).toMatch(/bb plugin (?:install|build) docs/);",
      "expect(out).toMatch(new RegExp(`\\\\n  bb ${path}[^\\\\n]* --json\\\\n`));",
      'defineCli({ name: "acme", summary: "Acme tools" });',
      'expect(out).toContain("## bb acme — Acme tools");',
      'expect(out).toContain("bb acme issues [--json]");',
      'expect(out).toContain("bb thread list   List threads");',
      'fireEvent.change(input, { target: { value: " bb " } });',
      'expect(out).toContain("bb shiny thing");',
      'expect(out).toContain("Usage:\\n  bb connect status");',
      "",
    ].join("\n"),
    "packages/plugin-sdk/src/connect.test.ts": [
      'const cli = defineCli({ name: "connect", summary: "Remote access" });',
      'expect(out).toContain("Usage:\\n  bb connect status");',
      "",
    ].join("\n"),
    "packages/plugin-sdk/README.md": "List them with `bb thread list   List threads`.\n",
    "plugins/connect/package.json": manifest("bb-plugin-connect"),
    "plugins/connect/src/cli.test.ts": 'expect(out).toContain("Usage:\\n  bb thread list");\n',
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
  const spec = readFileSync(path.join(root, "packages/plugin-sdk/src/help.test.ts"), "utf8");

  test("a command line in a test becomes 1ma as the CLI prints it", () => {
    assert.match(spec, /"Usage:\\n {2}1ma memory catalog"/);
    assert.match(spec, /"1ma task tell\|message <id>"/);
    assert.match(spec, /\/1ma plugin \(\?:install\|build\) docs\//);
    assert.ok(spec.includes("new RegExp(`\\\\n  1ma ${path}[^\\\\n]* --json\\\\n`)"));
  });

  test("a CLI the test defines names its own commands, even one named like a cloud service", () => {
    assert.match(spec, /"## 1ma acme — Acme tools"/);
    assert.match(spec, /"1ma acme issues \[--json\]"/);
    assert.match(spec, /"Usage:\\n {2}bb connect status"/);
    assert.match(
      readFileSync(path.join(root, "packages/plugin-sdk/src/connect.test.ts"), "utf8"),
      /"Usage:\\n {2}1ma connect status"/,
    );
  });

  test("a doc the rebrand leaves alone does not hold a command at bb", () => {
    assert.match(spec, /"1ma task list {3}List threads"/);
  });

  test("a bare value, the product and a test 1ma leaves alone keep bb", () => {
    assert.match(spec, /value: " bb "/);
    assert.match(spec, /"bb shiny thing"/);
    assert.match(
      readFileSync(path.join(root, "plugins/connect/src/cli.test.ts"), "utf8"),
      /"Usage:\\n {2}bb thread list"/,
    );
  });
});

describe("a test follows a template of its own package that it fills", () => {
  const root = tree({
    "packages/templates/package.json": manifest("@bb/templates"),
    "packages/templates/src/scaffold.ts": [
      "export const usage = (id) => [`  bb ${id} add <title> [--json]`, `  bb ${id} done <id> [--json]`];",
      "",
    ].join("\n"),
    "packages/templates/test/scaffold.test.ts": 'expect(app).toContain("bb scoped add");\n',
    "packages/other/package.json": manifest("@bb/other", { "@bb/templates": "workspace:*" }),
    "packages/other/test/other.test.ts": 'expect(app).toContain("bb scoped add");\n',
    "packages/shared/package.json": manifest("@bb/shared"),
    "packages/shared/src/hint.ts":
      'export const hint = "Install it with bb plugin install docs, then reload.";\n',
    "apps/web/package.json": manifest("@bb/web", { "@bb/shared": "workspace:*" }),
    "apps/web/src/setup.ts":
      "export const setup = (name) => ({ command: `bb plugin install ${name}` });\n",
    "apps/web/src/setup.test.ts":
      'expect(setup("docs")).toEqual({ command: "bb plugin install docs" });\n',
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
  const read = (file) => readFileSync(path.join(root, file), "utf8");

  test("one word between the parts of a renamed template fills it", () => {
    assert.match(read("packages/templates/test/scaffold.test.ts"), /"1ma scoped add"/);
  });

  test("a template of another package does not speak for the test", () => {
    assert.match(read("packages/other/test/other.test.ts"), /"bb scoped add"/);
  });

  test("a value at the end of a template that stays bb keeps its test", () => {
    assert.match(read("apps/web/src/setup.ts"), /`bb plugin install \$\{name\}`/);
    assert.match(read("apps/web/src/setup.test.ts"), /"bb plugin install docs"/);
  });
});

describe("a markdown line that starts inside a code span", () => {
  const root = tree({
    "packages/templates/package.json": manifest("@bb/templates"),
    "packages/templates/src/templates/guide.md": [
      "Pass text from a file: `bb thread tell <id>",
      "--message-file <path>` and `bb thread spawn --prompt-file <path>` (use `-`).",
      "",
    ].join("\n"),
    "packages/templates/test/suggest.test.ts": 'expect(suggest).toBe("bb thread spawn");\n',
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("teaches the tests where it renamed bb", () => {
    rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
    assert.match(
      readFileSync(path.join(root, "packages/templates/src/templates/guide.md"), "utf8"),
      /`1ma task spawn --prompt-file <path>`/,
    );
    assert.match(
      readFileSync(path.join(root, "packages/templates/test/suggest.test.ts"), "utf8"),
      /toBe\("1ma task spawn"\)/,
    );
  });
});

describe("a rename with a suffix", () => {
  const root = tree({
    "plugins/claude/package.json": manifest("bb-plugin-claude"),
    "plugins/claude/src/names.ts": [
      'export const NAME = "bb-global-skills";',
      'export const salt = "bb-global-skills-v1";',
      "",
    ].join("\n"),
    "plugins/claude/src/names.test.ts": [
      'expect(commands).toContain("bb-global-skills-1a2b3c4d:secrets");',
      "expect(name).toMatch(/^bb-global-skills-[0-9a-f]{8}$/u);",
      'expect(salt).toBe("bb-global-skills-v1");',
      "",
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("renames the name the code derives from it and keeps the suffix", () => {
    rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
    const spec = readFileSync(path.join(root, "plugins/claude/src/names.test.ts"), "utf8");
    assert.match(spec, /"1ma-skills-1a2b3c4d:secrets"/);
    assert.match(spec, /\/\^1ma-skills-\[0-9a-f\]\{8\}\$\/u/);
    assert.match(spec, /"bb-global-skills-v1"/);
    assert.match(
      readFileSync(path.join(root, "plugins/claude/src/names.ts"), "utf8"),
      /"1ma-skills";\nexport const salt = "bb-global-skills-v1";/,
    );
  });
});

describe("values compared with what earlier builds wrote", () => {
  const root = tree({
    "packages/config/package.json": manifest("@bb/config"),
    "packages/config/src/cli-command.ts":
      'export const CLI_LAUNCHER_MARKER =\n  "Written by bb: runs the bb command of the bb installed on this computer.";\n',
  });
  after(() => rmSync(root, { recursive: true, force: true }));

  test("the CLI launcher marker stays the one 1ma has written since stage 2", () => {
    rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
    assert.match(
      readFileSync(path.join(root, "packages/config/src/cli-command.ts"), "utf8"),
      /"Written by 1ma: runs the bb command of the 1ma installed on this computer\."/,
    );
  });
});

test("conversation labels change while routes, mentions and operating-system threads keep their names", () => {
  const ui = { kind: "jsx-text", file: "apps/app/src/Test.tsx" };
  const convert = (value) => rebrandString(value, ui, rules).result;
  assert.equal(convert("Archive threads?"), "Archive tasks?");
  assert.equal(convert("held_by like 'thread:%'"), "held_by like 'thread:%'");
  assert.equal(
    convert(`threads.${PLACEHOLDER} takes thread IDs`),
    `threads.${PLACEHOLDER} takes task IDs`,
  );
  assert.equal(convert("Thread not found"), "Task not found");
  assert.equal(convert("Threads"), "Tasks");
  assert.equal(
    convert("CREATE INDEX example ON threads (status)"),
    "CREATE INDEX example ON threads (status)",
  );
  assert.equal(convert("Thread-scoped terminal"), "Task-scoped terminal");
  assert.equal(convert("Show per-thread state"), "Show per-task state");
  assert.equal(convert("Use the `per-thread` option"), "Use the `per-thread` option");
  assert.equal(convert("Open thread-storage"), "Open thread-storage");
  assert.equal(convert("Open thread @thread:thr_abc"), "Open task @thread:thr_abc");
  assert.equal(convert("Visit /api/v1/threads"), "Visit /api/v1/threads");
  assert.equal(
    rebrandString(
      "Every query runs on the server's main thread",
      { ...ui, file: "packages/db/scripts/check-query-costs.ts" },
      loaded,
    ).result,
    "Every query runs on the server's main thread",
  );
});

test("the guide describes returned tasks and retains the actual JSON keys", () => {
  const guide = { kind: "jsx-text", file: "packages/templates/src/templates/bb-guide-json.md" };
  const input = "{thread: {id}, threads: [threadId]} (the thread is archived)";
  assert.equal(
    rebrandString(input, guide, rules).result,
    "{thread: {id}, threads: [threadId]} (the task is archived)",
  );
});

test("guide examples preserve API arguments and name the current CLI paths", () => {
  const ui = { kind: "jsx-text", file: "plugins/example/skills/example/SKILL.md" };
  const convert = (value) => rebrandString(value, ui, rules).result;
  assert.equal(
    convert("Render <Row thread={thread} /> for this thread."),
    "Render <Row thread={thread} /> for this task.",
  );
  assert.equal(
    convert("Use `thread get|view|status` and `bb push-notifications thread <thread>`."),
    "Use `task get|view|status` and `1ma push-notifications task <task>`.",
  );
  assert.equal(convert("Use `thread stop` to end a run."), "Use `task stop` to end a run.");
  const example = { ...ui, kind: "code-block" };
  assert.equal(
    rebrandString('description: "Newest thread on top."', example, rules).result,
    'description: "Newest task on top."',
  );
  assert.equal(
    rebrandString('id: "thread", // thread rows persist it', example, rules).result,
    'id: "thread", // task rows persist it',
  );
});

describe("conversation wording in reviewed contexts", () => {
  const productText = (text) => rebrandString(text, { kind: "jsx-text" }, rules).result;
  for (const statement of [
    "UPDATE runs SET notification_error = 'Origin thread is archived or deleted'",
    "REPLACE INTO errors VALUES ('Origin thread is archived or deleted')",
  ]) {
    test(`keeps literals in ${statement.split(" ")[0]} statements`, () => {
      assert.equal(productText(statement), statement);
    });
  }

  test("keeps the CPU clock's operating-system thread", () => {
    const clock = "thread CPU time (process.threadCpuUsage)";
    assert.equal(productText(clock), clock);
  });

  test("distinguishes a provider session from its hosting conversation", () => {
    assert.equal(
      productText("Cannot resume thread A: provider thread B is already hosted by thread C"),
      "Cannot resume task A: provider thread B is already hosted by task C",
    );
  });

  for (const [before, after] of [
    ["parent-thread triage", "parent-task triage"],
    ["just like clear-thread. Each clear", "just like clear-task. Each clear"],
    ["Clear-thread, clear-archived-files", "Clear-task, clear-archived-files"],
  ]) {
    test(`renames ${before} in prose`, () => {
      assert.equal(productText(before), after);
    });
  }
});

test("rendered expectations follow counts and composed row titles without changing resource IDs", () => {
  const root = tree({
    "apps/app/package.json": manifest("@bb/app"),
    "apps/app/src/rows.ts": [
      'const countLabel = `${count} thread${count === 1 ? "" : "s"} selected`;',
      'const caption = "Parent thread";',
      "const disclosure = `Collapse ${title} threads`;",
      "const reveal = `Expand ${title} threads`;",
    ].join("\n"),
    "apps/app/src/rows.test.ts": [
      'const row = { title: "Parent thread" };',
      'expect(countLabel).toBe("3 threads selected");',
      'expect(disclosure).toBe("Collapse Parent thread threads");',
      'expect(label).toBe(`${open ? "Expand" : "Collapse"} Parent thread threads`);',
      'expect(other).toBe(`${open ? "Expand" : wording} Parent thread threads`);',
      'expect(row.id).toBe("thread-test");',
      'send({ text: "delay:500 thread A should stop" });',
      "type Rendered = `Collapse ${string} threads`;",
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
  const result = readFileSync(path.join(root, "apps/app/src/rows.test.ts"), "utf8");
  assert.match(result, /"3 tasks selected"/u);
  assert.match(result, /"Collapse Parent task tasks"/u);
  assert.match(result, /`\$\{open \? "Expand" : "Collapse"\} Parent task tasks`/u);
  assert.match(result, /`\$\{open \? "Expand" : wording\} Parent task threads`/u);
  assert.match(result, /"thread-test"/u);
  assert.match(result, /"delay:500 thread A should stop"/u);
});

test("a word a keep rule holds stays only where the test quotes the rule's whole phrase", () => {
  const root = tree({
    "packages/runtime/package.json": manifest("@bb/runtime"),
    "packages/runtime/src/runtime.ts": [
      'log(`Deferring the restart for thread "${id}": thread "${busy}" is mid-turn.`);',
      'log(`Cannot resume thread "${id}": provider thread "${providerId}" is hosted elsewhere`);',
    ].join("\n"),
    "packages/runtime/src/runtime.test.ts": [
      "expect(line.includes('thread \"t-busy\"')).toBe(true);",
      "expect(line.includes('provider thread \"p-1\"')).toBe(true);",
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
  const source = readFileSync(path.join(root, "packages/runtime/src/runtime.ts"), "utf8");
  assert.match(source, /: task "\$\{busy\}"/u);
  assert.match(source, /provider thread "\$\{providerId\}"/u);
  const result = readFileSync(path.join(root, "packages/runtime/src/runtime.test.ts"), "utf8");
  assert.match(result, /'task "t-busy"'/u);
  assert.match(result, /'provider thread "p-1"'/u);
});

test("expected text follows renamed ID placeholders but keeps protocol methods and IDs", () => {
  const root = tree({
    "apps/cli/package.json": manifest("@bb/cli"),
    "apps/cli/src/guide.ts": [
      'export const usage = "List this thread with bb terminal list --thread <thread-id>";',
      'export const scope = "for thread";',
    ].join("\n"),
    "apps/cli/src/guide.test.ts": [
      'expect(out).toContain("List this thread with bb terminal list --thread <thread-id>");',
      "expect(error).toThrow(/Invalid JSON-RPC result for thread\\/fork/);",
      'expect(lookup("thread-test")).toBe("hi for thread-test");',
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
  const result = readFileSync(path.join(root, "apps/cli/src/guide.test.ts"), "utf8");
  assert.match(result, /"List this task with 1ma terminal list --task <task-id>"/u);
  assert.match(result, /result for thread\\\/fork/u);
  assert.match(result, /"hi for thread-test"/u);
});

test("a lone noun the UI displays is product text, the same word as a value stays code", () => {
  const root = tree({
    "apps/app/package.json": manifest("@bb/app"),
    "apps/app/src/nouns.tsx": [
      'export const count = <span>{pluralize(project.threads.length, "thread")}</span>;',
      'export const usage = `in ${plural(report.count, "thread")}`;',
      'export const archived = <span>{n} {n === 1 ? "thread" : "threads"}</span>;',
      'const label = single ? "thread" : `${n} threads`;',
      'const noun = (ids: string[]) => (ids.length === 1 ? "thread" : "threads");',
      'const route = nested ? "thread" : "project";',
      'const kind = lookup(project, "thread");',
      'const surface = compact ? "thread-compact" : "thread";',
      'const aliases = ["clear-thread"];',
    ].join("\n"),
  });
  after(() => rmSync(root, { recursive: true, force: true }));
  rebrandTree(root, { ...rules, testReplace: [], testKeep: [] }, { write: true });
  const result = readFileSync(path.join(root, "apps/app/src/nouns.tsx"), "utf8");
  assert.match(result, /pluralize\(project\.threads\.length, "task"\)/u);
  assert.match(result, /plural\(report\.count, "task"\)/u);
  assert.match(result, /n === 1 \? "task" : "tasks"/u);
  assert.match(result, /single \? "task" : `\$\{n\} tasks`/u);
  assert.match(result, /ids\.length === 1 \? "task" : "tasks"/u);
  assert.match(result, /nested \? "thread" : "project"/u);
  assert.match(result, /lookup\(project, "thread"\)/u);
  assert.match(result, /compact \? "thread-compact" : "thread"/u);
  assert.match(result, /\["clear-thread"\]/u);
});

describe("a testReplace rule that names the 1ma commit", () => {
  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const URL_TEST = "packages/templates/test/plugin-scaffold.test.ts";
  const fixture = () =>
    tree({
      "packages/templates/package.json": manifest("@bb/templates"),
      [URL_TEST]: 'expect(url).toBe("https://example.test/desktop-v0.9.0/r/{name}.json");\n',
    });
  const pin = {
    file: URL_TEST,
    find: '"https://example.test/desktop-v0.9.0/r/{name}.json"',
    replace: '"https://example.test/<oneMaCommit>/r/{name}.json"',
    reason: "test",
  };

  test("expects the commit the tree is prepared from", () => {
    const root = fixture();
    after(() => rmSync(root, { recursive: true, force: true }));
    rebrandTree(root, withOneMaCommit({ ...rules, testReplace: [pin], testKeep: [] }, COMMIT), {
      write: true,
    });
    assert.equal(
      readFileSync(path.join(root, URL_TEST), "utf8"),
      `expect(url).toBe("https://example.test/${COMMIT}/r/{name}.json");\n`,
    );
  });

  test("never writes the placeholder into a test", () => {
    const root = fixture();
    after(() => rmSync(root, { recursive: true, force: true }));
    assert.throws(
      () => rebrandTree(root, { ...rules, testReplace: [pin], testKeep: [] }, { write: true }),
      /<oneMaCommit>/,
    );
    assert.match(readFileSync(path.join(root, URL_TEST), "utf8"), /desktop-v0\.9\.0/);
  });

  test("takes only a full commit", () => {
    assert.throws(() => withOneMaCommit({ ...rules, testReplace: [pin] }, "main"), /commit/);
  });
});

describe("bb links the owner moved to 1ma", () => {
  const owned = {
    ...rules,
    replace: loaded.replace,
    keep: loaded.keep,
    product: loaded.product,
  };
  const value = (file) => ({ kind: "value", file });
  const text = (file) => ({ kind: "jsx-text", file });
  const moved = (input, context) => rebrandString(input, context, owned).result;

  test("Help, View License opens 1ma's license page, which carries bb's notice", () => {
    assert.equal(
      moved("https://github.com/get-bb/bb/blob/main/LICENSE", value("apps/desktop/src/menu.ts")),
      "https://github.com/1ma-ai/1ma/blob/main/desktop/LICENSE",
    );
  });

  test("the local editor setup guide is 1ma's", () => {
    assert.equal(
      moved(
        "https://github.com/get-bb/bb/blob/main/docs/multiple-devices.md#open-bb-from-another-browser",
        value("apps/app/src/views/SettingsView.tsx"),
      ),
      "https://github.com/1ma-ai/1ma/blob/main/docs/local-editor-integration.md",
    );
  });

  test("the GitHub star prompt asks for a star for 1ma", () => {
    assert.equal(
      moved("https://github.com/get-bb/bb", value("plugins/github-star/app.tsx")),
      "https://github.com/1ma-ai/1ma",
    );
    assert.equal(
      moved("A star on GitHub helps bb grow.", text("plugins/github-star/app.tsx")),
      "A star on GitHub helps 1ma grow.",
    );
  });

  test("the 1ma harness sends a broken install to 1ma's bug reports", () => {
    assert.equal(
      moved("https://github.com/get-bb/bb", value("plugins/bb-harness/src/declaration.ts")),
      "https://github.com/1ma-ai/1ma/issues/new",
    );
  });

  test("plugin authors are sent to bb's source as the project 1ma is built on", () => {
    assert.equal(
      moved(
        "Confused by the API, or need something the types don't explain? Clone the BB\nrepo and read the source: <https://github.com/get-bb/bb>.\n",
        value("packages/templates/src/plugin-scaffold.ts"),
      ),
      "Confused by the API, or need something the types don't explain? Clone bb, the\nopen-source project 1ma is built on, and read its source: <https://github.com/get-bb/bb>.\n",
    );
    assert.equal(
      moved(
        "// Confused by the API, or need a symbol that isn't here? Clone the BB repo",
        value("packages/plugin-sdk/scripts/build-bundled-dts.mjs"),
      ),
      "// Confused by the API, or need a symbol that isn't here? Clone bb, the open-source project 1ma is built on,",
    );
  });

  test("bb's repository stays where bb itself is meant", () => {
    for (const file of [
      "plugins/docs/package.json",
      "plugins/bb-guide/skills/1ma-plugin-authoring/references/distribution.md",
    ])
      assert.equal(
        moved("https://github.com/get-bb/bb", value(file)),
        "https://github.com/get-bb/bb",
      );
  });
});
