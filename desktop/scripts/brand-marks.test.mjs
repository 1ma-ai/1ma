import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { MARK_COMPONENT, checkBrandMarks, filesWithBbMark, squaresOf } from "./brand-marks.mjs";
import { loadRules } from "./rebrand.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
const icon = readFileSync(path.join(repo, "plugins/1ma-brand/assets/icon.svg"), "utf8");
const rules = loadRules();
const scratch = mkdtempSync(path.join(tmpdir(), "1ma-brand-marks-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const noImages = path.join(scratch, "no-images.json");
writeFileSync(noImages, "{}\n");

const BB_PATH = '<path d="M243.173 132.901C209.16 110.325 161.732 109.355Z"/>';
const component = (svg = icon) => {
  const tuples = squaresOf(svg).map((square) => `  [${square.replaceAll(",", ", ")}],`);
  const viewBox = svg.match(/viewBox="([^"]+)"/)[1];
  return `const MARK_SQUARES = [\n${tuples.join("\n")}\n];\nexport const svg = <svg viewBox="${viewBox}" />;\n`;
};

function tree(files) {
  const root = mkdtempSync(path.join(scratch, "tree-"));
  for (const [file, text] of Object.entries({ [MARK_COMPONENT]: component(), ...files })) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

describe("the bb mark in the shipped tree", () => {
  test("a plugin icon and the top-level logo that still draw bb fail prepare by name", () => {
    const root = tree({
      "plugins/bb-harness/icons/bb.svg": `<svg>${BB_PATH}</svg>`,
      "assets/bb-logo.svg": `<svg><path d="M243.173,132.901"/></svg>`,
      "plugins/bb-harness/package.json": "{}",
    });
    assert.deepEqual(filesWithBbMark(root, rules), [
      "assets/bb-logo.svg",
      "plugins/bb-harness/icons/bb.svg",
    ]);
    assert.throws(
      () => checkBrandMarks(root, rules, icon),
      /plugins\/bb-harness\/icons\/bb\.svg draws the bb mark/,
    );
  });

  test("bb's own website is not shipped and may keep its mark", () => {
    const root = tree({ "apps/web/public/brand/bb-logo-flat-black.svg": BB_PATH });
    assert.deepEqual(filesWithBbMark(root, rules), []);
    assert.doesNotThrow(() => checkBrandMarks(root, rules, icon, { lockPath: noImages }));
  });

  test("the mark component passes only while it draws the 1ma icon's squares", () => {
    assert.doesNotThrow(() => checkBrandMarks(tree({}), rules, icon, { lockPath: noImages }));
    const moved = icon.replace('x="540" y="190"', 'x="541" y="190"');
    assert.throws(
      () => checkBrandMarks(tree({ [MARK_COMPONENT]: component(moved) }), rules, icon),
      /bb-mark\.tsx does not draw the squares of the 1ma icon/,
    );
    assert.throws(
      () =>
        checkBrandMarks(
          tree({ [MARK_COMPONENT]: `export const d = "${BB_PATH}";\n` }),
          rules,
          icon,
        ),
      /bb-mark\.tsx draws the bb mark/,
    );
  });

  test("a copy of bb's outline written with other spacing still fails", () => {
    const root = tree({
      "plugins/new-agent/icons/agent.svg": '<svg><path d="M 243.173 132.901"/></svg>',
    });
    assert.deepEqual(filesWithBbMark(root, rules), ["plugins/new-agent/icons/agent.svg"]);
  });

  test("a new, changed or gone shipped image fails prepare by name until the lock is rewritten", () => {
    const lockPath = path.join(scratch, "images.json");
    const root = tree({
      "apps/desktop/assets/icon.png": "1ma icon",
      "apps/web/public/bb.png": "bb's website",
    });
    checkBrandMarks(root, rules, icon, { lockPath, update: true });
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(lockPath, "utf8"))), [
      "apps/desktop/assets/icon.png",
    ]);
    assert.doesNotThrow(() => checkBrandMarks(root, rules, icon, { lockPath }));

    writeFileSync(path.join(root, "apps/desktop/assets/icon-beta.png"), "bb icon");
    assert.throws(
      () => checkBrandMarks(root, rules, icon, { lockPath }),
      /apps\/desktop\/assets\/icon-beta\.png is a new or changed image/,
    );
    rmSync(path.join(root, "apps/desktop/assets/icon-beta.png"));
    writeFileSync(path.join(root, "apps/desktop/assets/icon.png"), "bb icon");
    assert.throws(
      () => checkBrandMarks(root, rules, icon, { lockPath }),
      /apps\/desktop\/assets\/icon\.png is a new or changed image/,
    );
    rmSync(path.join(root, "apps/desktop/assets/icon.png"));
    assert.throws(
      () => checkBrandMarks(root, rules, icon, { lockPath }),
      /apps\/desktop\/assets\/icon\.png is gone/,
    );
  });

  test("a bb release without the mark component asks to update the guard", () => {
    const root = mkdtempSync(path.join(scratch, "empty-"));
    assert.throws(() => checkBrandMarks(root, rules, icon), /bb no longer has .*bb-mark\.tsx/);
  });
});
