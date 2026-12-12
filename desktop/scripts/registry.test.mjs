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
import { REGISTRY_DIR, SCAFFOLD, SCAFFOLD_TEST, checkRegistry, pinRegistry } from "./registry.mjs";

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

// bb's scaffold test, which expects the URL a 0.9.0 install writes.
const BB_SCAFFOLD_TEST = [
  '    expect(components.registries["@bb"]).toBe(',
  '      "https://raw.githubusercontent.com/get-bb/bb/desktop-v0.9.0/packages/plugin-registry/r/{name}.json",',
  "    );",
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

  test("points a new plugin's components.json at this 1ma commit's registry", () => {
    const root = tree({ [SCAFFOLD]: BB_SCAFFOLD, [SCAFFOLD_TEST]: BB_SCAFFOLD_TEST });
    pinRegistry(root, COMMIT);
    const pinned = readFileSync(path.join(root, SCAFFOLD), "utf8");
    assert.ok(
      pinned.includes(
        "`https://raw.githubusercontent.com/1ma-ai/1ma/${registryRef(bbVersion)}/desktop/registry/r/{name}.json`",
      ),
      pinned,
    );
    assert.ok(pinned.includes(`return bbVersion === "0.0.0" ? "main" : "${COMMIT}";`), pinned);
    assert.ok(!pinned.includes("get-bb/bb"), pinned);
    assert.ok(!pinned.includes("desktop-v"), pinned);
  });

  test("has bb's scaffold test expect the pinned URL", () => {
    const root = tree({ [SCAFFOLD]: BB_SCAFFOLD, [SCAFFOLD_TEST]: BB_SCAFFOLD_TEST });
    pinRegistry(root, COMMIT);
    assert.equal(
      readFileSync(path.join(root, SCAFFOLD_TEST), "utf8"),
      BB_SCAFFOLD_TEST.replace(
        "https://raw.githubusercontent.com/get-bb/bb/desktop-v0.9.0/packages/plugin-registry/r/{name}.json",
        `https://raw.githubusercontent.com/1ma-ai/1ma/${COMMIT}/desktop/registry/r/{name}.json`,
      ),
    );
  });

  test("stops when bb no longer writes the registry URL as 1ma expects", () => {
    const root = tree({
      [SCAFFOLD]: BB_SCAFFOLD.replace("get-bb/bb/", "get-bb/bb-ui/"),
      [SCAFFOLD_TEST]: BB_SCAFFOLD_TEST,
    });
    assert.throws(() => pinRegistry(root, COMMIT), /plugin-scaffold\.ts/);
    const moved = tree({
      [SCAFFOLD]: BB_SCAFFOLD.replace("desktop-v", "v"),
      [SCAFFOLD_TEST]: BB_SCAFFOLD_TEST,
    });
    assert.throws(() => pinRegistry(moved, COMMIT), /plugin-scaffold\.ts/);
    const untested = tree({ [SCAFFOLD]: BB_SCAFFOLD, [SCAFFOLD_TEST]: "no URL here\n" });
    assert.throws(() => pinRegistry(untested, COMMIT), /plugin-scaffold\.test\.ts/);
    assert.equal(readFileSync(path.join(untested, SCAFFOLD), "utf8"), BB_SCAFFOLD);
  });

  test("refuses anything but a full commit", () => {
    const root = tree({ [SCAFFOLD]: BB_SCAFFOLD, [SCAFFOLD_TEST]: BB_SCAFFOLD_TEST });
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
