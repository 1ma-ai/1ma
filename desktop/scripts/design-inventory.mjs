import { globSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DESIGN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../design");

const ROOTS = ["apps/app/src", "packages/shared-ui/src", "plugins"];
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "__tests__", "stories"]);
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".css"]);
const SKIP_FILES = /\.(test|spec|stories)\.[^.]+$/;
const SITE = [
  /(?<![\w-])rounded(?![\w])/,
  /(?<![\w-])(inset-|drop-)?shadow(?![\w])/,
  /\b(border\w*Radius|boxShadow)\b/,
  /(?<![\w-])(border(-[a-z]+)*-radius|box-shadow)\s*:/,
  /^--(radius|shadow)[\w-]*\s*:/,
  // bb's fade on quiet text, too pale in 1ma's palette.
  /(?<![\w-])text-subtle-foreground\/75(?!\d)/,
];
// A declaration whose value goes on to the next lines.
const OPEN_CSS = /^(--(radius|shadow)[\w-]*|(border(-[a-z]+)*-radius|box-shadow))\s*:[^;{]*$/;
const OPEN_JS = /\b(border\w*Radius|boxShadow)\s*:\s*$/;

function* files(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* files(full);
    } else if (EXTENSIONS.has(path.extname(entry.name)) && !SKIP_FILES.test(entry.name)) {
      yield full;
    }
  }
}

export function scanDesign(tree, roots = ROOTS) {
  const rows = [];
  for (const root of roots) {
    for (const file of files(path.join(tree, root))) {
      const relative = path.relative(tree, file).split(path.sep).join("/");
      const lines = readFileSync(file, "utf8")
        .split("\n")
        .map((raw) => raw.trim());
      let inComment = false;
      for (let at = 0; at < lines.length; at += 1) {
        let line = lines[at];
        if (inComment) {
          inComment = !line.includes("*/");
          continue;
        }
        if (line.startsWith("//")) continue;
        if (line.startsWith("/*")) {
          inComment = !line.includes("*/");
          continue;
        }
        if (!SITE.some((pattern) => pattern.test(line))) continue;
        if (OPEN_CSS.test(line)) {
          while (!line.includes(";") && at + 1 < lines.length) line = `${line} ${lines[++at]}`;
        } else if (OPEN_JS.test(line) && at + 1 < lines.length) {
          line = `${line} ${lines[++at]}`;
        }
        rows.push(JSON.stringify([relative, line]));
      }
    }
  }
  return rows.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export const formatDesignInventory = (rows) => `[\n${rows.join(",\n")}\n]\n`;

const rowsOf = (text) =>
  text
    .split("\n")
    .map((line) => line.replace(/,$/, ""))
    .filter((line) => line.startsWith("["));

function counted(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row, (counts.get(row) ?? 0) + 1);
  return counts;
}

const surplus = (from, to) =>
  [...from].flatMap(([row, count]) => Array(Math.max(0, count - (to.get(row) ?? 0))).fill(row));

export function diffDesignInventory(expected, actual) {
  const before = counted(rowsOf(expected));
  const after = counted(rowsOf(actual));
  return { added: surplus(after, before), removed: surplus(before, after) };
}

function checkLock(tree, { roots, lockPath, update, mismatch }) {
  const inventory = formatDesignInventory(scanDesign(tree, roots));
  if (update) {
    writeFileSync(lockPath, inventory);
    return;
  }
  const { added, removed } = diffDesignInventory(readFileSync(lockPath, "utf8"), inventory);
  if (added.length === 0 && removed.length === 0) return;
  const lines = [...removed.map((row) => `- ${row}`), ...added.map((row) => `+ ${row}`)];
  throw new Error(mismatch(added.length, removed.length, lines.slice(0, 60).join("\n")));
}

export function checkDesignInventory(
  tree,
  { lockPath = path.join(DESIGN_DIR, "inventory.json"), update = false } = {},
) {
  checkLock(tree, {
    roots: ROOTS,
    lockPath,
    update,
    mismatch: (added, removed, lines) =>
      `bb's corners, shadows and faded quiet text no longer match desktop/design/inventory.json (${added} new or changed, ${removed} gone):\n${lines}\nGive each new or changed site its role's step (docs/design-system.md), in a patch where bb's step is wrong, and rerun prepare with --update-design-lock.`,
  });
}

export const PLUGINS_LOCK = path.join(DESIGN_DIR, "plugins.json");

export function checkPluginsDesign(repo, { lockPath = PLUGINS_LOCK, update = false } = {}) {
  checkLock(repo, {
    roots: ["plugins"],
    lockPath,
    update,
    mismatch: (added, removed, lines) =>
      `The corners, shadows and faded quiet text of 1ma's plugins no longer match ${path.relative(repo, lockPath)} (${added} new or changed, ${removed} gone):\n${lines}\nGive each new or changed site its role's step (docs/design-system.md) and run pnpm run design:update.`,
  });
}

// 1ma's own plugin files that write text in the red meant for fills.
export function plainRedText(repo) {
  const root = path.join(repo, "plugins");
  const own = globSync("**/*.tsx", {
    cwd: root,
    exclude: (name) =>
      /(^|\/)(node_modules|dist)$|^1ma-sidebar\/app$|components\/ui$/.test(name) ||
      name.endsWith(".test.tsx"),
  });
  const wrong = own.filter((file) =>
    /(?<![\w-])text-destructive(?![\w-])/.test(readFileSync(path.join(root, file), "utf8")),
  );
  return { own, wrong };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const update = process.argv.includes("--update");
  checkPluginsDesign(path.resolve(DESIGN_DIR, "../.."), { update });
  console.log(
    update
      ? "wrote desktop/design/plugins.json; review its diff before committing"
      : "the corners, shadows and faded quiet text of 1ma's plugins match desktop/design/plugins.json",
  );
}
