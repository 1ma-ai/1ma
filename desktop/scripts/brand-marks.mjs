// bb draws its mark in shipped files: images and a React component. 1ma
// replaces each with the 1ma mark (the asset map in prepare.mjs and the
// brand-mark patch), and prepare fails while a shipped file still holds bb's
// outline, or while a shipped image is new, changed or gone against the
// reviewed lock, so a mark a new bb release adds is caught before it ships.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REBRAND_DIR, walk } from "./rebrand.mjs";

// The start of the bb mark's outline, the same in every file that draws it.
export const BB_MARK = /M\s*243\.173[\s,]+132\.901/;
export const IMAGES_LOCK = path.join(REBRAND_DIR, "images.json");
export const MARK_COMPONENT = "packages/shared-ui/src/components/ui/bb-mark.tsx";
const TEXT = /\.(svg|[cm]?[jt]sx?|html|css|json|md)$/;
const IMAGE = /\.(svg|png|icns|ico|jpe?g|webp|gif)$/i;

function shippedFiles(root, rules) {
  const skip = new Set(rules.skipDirectories);
  const files = [];
  for (const top of [...rules.roots, "assets"]) {
    const dir = path.join(root, top);
    if (existsSync(dir) && statSync(dir).isDirectory()) walk(root, top, skip, files);
  }
  return files
    .filter((file) => !rules.notShipped.some((prefix) => file.startsWith(prefix)))
    .toSorted();
}

export function filesWithBbMark(root, rules) {
  return shippedFiles(root, rules).filter(
    (file) => TEXT.test(file) && BB_MARK.test(readFileSync(path.join(root, file), "utf8")),
  );
}

function imageLock(root, rules) {
  const images = {};
  for (const file of shippedFiles(root, rules).filter((name) => IMAGE.test(name))) {
    images[file] = createHash("sha256")
      .update(readFileSync(path.join(root, file)))
      .digest("hex");
  }
  return `${JSON.stringify(images, null, 2)}\n`;
}

function imageProblems(root, rules, { lockPath, update }) {
  const lock = imageLock(root, rules);
  if (update) {
    writeFileSync(lockPath, lock);
    return [];
  }
  const expected = JSON.parse(readFileSync(lockPath, "utf8"));
  const actual = JSON.parse(lock);
  return [
    ...Object.keys(actual)
      .filter((file) => expected[file] !== actual[file])
      .map((file) => `${file} is a new or changed image`),
    ...Object.keys(expected)
      .filter((file) => !(file in actual))
      .map((file) => `${file} is gone`),
  ];
}

const numbers = (text) => text.match(/\d+/g).map(Number).join(",");

export function squaresOf(svg) {
  return [...svg.matchAll(/<rect\b[^>]*>/g)].map(([tag]) => {
    const value = (name) => tag.match(new RegExp(`\\b${name}="(\\d+)"`))?.[1];
    return [value("x"), value("y"), value("width"), value("height")].join(",");
  });
}

export function squaresInComponent(source) {
  return [...source.matchAll(/\[\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\]/g)].map(([tuple]) =>
    numbers(tuple),
  );
}

export function checkBrandMarks(
  root,
  rules,
  icon,
  { lockPath = IMAGES_LOCK, update = false } = {},
) {
  const problems = [
    ...filesWithBbMark(root, rules).map((file) => `${file} draws the bb mark`),
    ...imageProblems(root, rules, { lockPath, update }),
  ];
  const component = path.join(root, MARK_COMPONENT);
  if (!existsSync(component)) {
    problems.push(`bb no longer has ${MARK_COMPONENT}; update brand-marks.mjs`);
  } else {
    const source = readFileSync(component, "utf8");
    const viewBox = icon.match(/viewBox="([^"]+)"/)?.[1];
    if (
      !source.includes(`viewBox="${viewBox}"`) ||
      squaresInComponent(source).join(" ") !== squaresOf(icon).join(" ")
    )
      problems.push(`${MARK_COMPONENT} does not draw the squares of the 1ma icon`);
  }
  if (problems.length > 0) {
    throw new Error(
      `the shipped tree must draw the 1ma mark, not bb's:\n${problems.join("\n")}\nReplace an icon through the asset map in prepare.mjs and the component through its 1ma patch. Look at each new or changed image; once none draws bb's mark, rerun prepare with --update-rebrand-lock and review the diff of desktop/rebrand/images.json.`,
    );
  }
}
