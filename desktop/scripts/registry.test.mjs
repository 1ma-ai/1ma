import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  GENERATOR,
  REGISTRY_DIR,
  SCAFFOLD,
  checkPatchedRegistry,
  checkRegistry,
  pinRegistry,
  stalePluginCopies,
} from "./registry.mjs";

const scratch = mkdtempSync(path.join(tmpdir(), "1ma-registry-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const COMMIT = "0123456789abcdef0123456789abcdef01234567";

// The lines of bb's plugin scaffold that name the component registry, as bb
// 0.51 writes them.
const BB_SCAFFOLD = [
  "function registryRef(bbVersion: string): string {",
  '  return bbVersion === "0.0.0" ? "main" : `desktop-v${bbVersion}`;',
  "}",
  "",
  "      registries: {",
  '        "@bb": `https://raw.githubusercontent.com/get-bb/bb/${registryRef(bbVersion)}/packages/plugin-registry/r/{name}.json`,',
  "      },",
].join("\n");

function tree(files) {
  const root = mkdtempSync(path.join(scratch, "tree-"));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

const listing = (dir) =>
  Object.fromEntries(
    readdirSync(dir)
      .toSorted()
      .map((name) => [name, readFileSync(path.join(dir, name), "utf8")]),
  );

describe("1ma's plugin component registry", () => {
  test("is kept in desktop/registry/r", () => {
    assert.equal(
      path.relative(path.resolve(REGISTRY_DIR, "../../.."), REGISTRY_DIR),
      path.join("desktop", "registry", "r"),
    );
  });

  test("points a new plugin's components.json at this 1ma commit's registry, development builds too", () => {
    const root = tree({ [SCAFFOLD]: BB_SCAFFOLD });
    pinRegistry(root, COMMIT);
    const pinned = readFileSync(path.join(root, SCAFFOLD), "utf8");
    assert.ok(
      pinned.includes(
        "`https://raw.githubusercontent.com/1ma-ai/1ma/${registryRef(bbVersion)}/desktop/registry/r/{name}.json`",
      ),
      pinned,
    );
    assert.ok(pinned.includes(`return "${COMMIT}";`), pinned);
    assert.ok(!pinned.includes('"main"'), pinned);
    assert.ok(!pinned.includes("get-bb/bb"), pinned);
    assert.ok(!pinned.includes("desktop-v"), pinned);
  });

  test("stops when bb no longer writes the registry URL as 1ma expects", () => {
    const root = tree({
      [SCAFFOLD]: BB_SCAFFOLD.replace("get-bb/bb/", "get-bb/bb-ui/"),
    });
    assert.throws(() => pinRegistry(root, COMMIT), /plugin-scaffold\.ts/);
    const moved = tree({
      [SCAFFOLD]: BB_SCAFFOLD.replace("desktop-v", "v"),
    });
    assert.throws(() => pinRegistry(moved, COMMIT), /plugin-scaffold\.ts/);
  });

  test("refuses anything but a full commit", () => {
    const root = tree({ [SCAFFOLD]: BB_SCAFFOLD });
    assert.throws(() => pinRegistry(root, "main"), /commit/);
    assert.equal(readFileSync(path.join(root, SCAFFOLD), "utf8"), BB_SCAFFOLD);
  });

  const generated = {
    "packages/plugin-registry/r/button.json": '{"name":"button"}\n',
    "packages/plugin-registry/r/dialog.json": '{"name":"dialog"}\n',
  };

  test("passes while the committed registry equals the one generated from the prepared tree", () => {
    const root = tree(generated);
    const committed = path.join(
      tree({ "r/button.json": '{"name":"button"}\n', "r/dialog.json": '{"name":"dialog"}\n' }),
      "r",
    );
    assert.doesNotThrow(() => checkRegistry(root, { dir: committed }));
  });

  test("names every component that changed, appeared or went away", () => {
    const root = tree({
      ...generated,
      "packages/plugin-registry/r/badge.json": '{"name":"badge"}\n',
    });
    const committed = path.join(
      tree({
        "r/button.json": '{"name":"button","old":true}\n',
        "r/card.json": '{"name":"card"}\n',
        "r/dialog.json": '{"name":"dialog"}\n',
      }),
      "r",
    );
    assert.throws(
      () => checkRegistry(root, { dir: committed }),
      (error) =>
        /desktop\/registry\/r/.test(error.message) &&
        /\+ badge\.json/.test(error.message) &&
        /~ button\.json/.test(error.message) &&
        /- card\.json/.test(error.message) &&
        !/dialog\.json/.test(error.message) &&
        /--update-registry-lock/.test(error.message),
    );
  });

  test("copies the generated registry over the committed one on update", () => {
    const root = tree(generated);
    const committed = path.join(
      tree({ "r/button.json": "{}\n", "r/card.json": '{"name":"card"}\n' }),
      "r",
    );
    checkRegistry(root, { dir: committed, update: true });
    assert.deepEqual(listing(committed), {
      "button.json": '{"name":"button"}\n',
      "dialog.json": '{"name":"dialog"}\n',
    });
  });

  test("stops when bb no longer generates a registry", () => {
    const root = tree({ "README.md": "no registry\n" });
    const committed = path.join(tree({ "r/button.json": "{}\n" }), "r");
    assert.throws(() => checkRegistry(root, { dir: committed }), /packages\/plugin-registry\/r/);
    assert.ok(existsSync(path.join(committed, "button.json")));
  });
});

describe("bb's registry after the 1ma patches", () => {
  const generator = (stale) =>
    [
      'const check = process.argv.includes("--check");',
      `if (check && ${stale}) {`,
      '  console.error("plugin registry is stale (changed r/skeleton.json). Run: node packages/plugin-registry/scripts/build-registry.mjs");',
      "  process.exit(1);",
      "}",
      'if (!check) console.error("the check must not rewrite the registry");',
      "process.exit(check ? 0 : 2);",
    ].join("\n");

  test("passes while bb's generator finds its committed registry up to date", () => {
    const root = tree({ [GENERATOR]: generator(false) });
    assert.doesNotThrow(() => checkPatchedRegistry(root));
  });

  test("stops when a patch changes a component without regenerating bb's registry, and says how to fix it", () => {
    const root = tree({ [GENERATOR]: generator(true) });
    assert.throws(
      () => checkPatchedRegistry(root),
      (error) =>
        /packages\/plugin-registry\/r/.test(error.message) &&
        /changed r\/skeleton\.json/.test(error.message) &&
        /amend the patch/.test(error.message),
    );
  });

  test("stops when bb no longer has the generator", () => {
    const root = tree({ "README.md": "no generator\n" });
    assert.throws(() => checkPatchedRegistry(root), /build-registry\.mjs/);
  });
});

describe("1ma's plugin copies of the registry", () => {
  test("equal the committed registry, so a patch that changes a component reaches them", () => {
    const { compared, stale } = stalePluginCopies(path.resolve(REGISTRY_DIR, "../../.."));
    assert.ok(compared > 0);
    assert.deepEqual(stale, []);
  });

  test("names the stale copy in another repository's plugins", () => {
    const [name] = readdirSync(REGISTRY_DIR)
      .toSorted()
      .filter((item) =>
        JSON.parse(readFileSync(path.join(REGISTRY_DIR, item), "utf8")).files?.some(
          (file) => typeof file.target === "string",
        ),
      );
    const file = JSON.parse(readFileSync(path.join(REGISTRY_DIR, name), "utf8")).files.find(
      (item) => typeof item.target === "string",
    );
    const repo = (content) =>
      tree({
        "plugins/1ma-other/components/ui/REGISTRY.md": "",
        [`plugins/1ma-other/${file.target}`]: content,
      });
    assert.deepEqual(stalePluginCopies(repo(file.content)).stale, []);
    assert.deepEqual(stalePluginCopies(repo(`${file.content}// edited\n`)).stale, [
      `plugins/1ma-other/${file.target} (${name})`,
    ]);
  });
});
