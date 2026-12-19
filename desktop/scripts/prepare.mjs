import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBrandMarks } from "./brand-marks.mjs";
import { checkDesignInventory } from "./design-inventory.mjs";
import { SCAFFOLD, checkPatchedRegistry, checkRegistry, pinRegistry } from "./registry.mjs";
import { loadRules } from "./rebrand.mjs";
import { applySeries, checkoutUpstream, describeFailures, git } from "./series.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const desktop = path.join(repo, "desktop");
const upstream = JSON.parse(readFileSync(path.join(desktop, "upstream.json"), "utf8"));

const ASSETS = [
  ["brand/1ma.icns", "apps/desktop/assets/icon.icns"],
  ["brand/1ma.icns", "apps/desktop/assets/icon-nightly.icns"],
  ["brand/app-icon-1024.png", "apps/desktop/assets/icon.png"],
  ["brand/app-icon-1024.png", "apps/desktop/assets/icon-nightly.png"],
  ["brand/app-icon-1024.png", "apps/desktop/assets/icon-dev.png"],
  ["plugins/1ma-brand/assets/icon.svg", "plugins/bb-harness/icons/bb.svg"],
  ["plugins/1ma-brand/assets/app-icon-192.png", "apps/app/public/icon-192.png"],
  ["plugins/1ma-brand/assets/app-icon-512.png", "apps/app/public/icon-512.png"],
  ["plugins/1ma-brand/assets/app-icon-192-maskable.png", "apps/app/public/icon-192-maskable.png"],
  ["plugins/1ma-brand/assets/app-icon-512-maskable.png", "apps/app/public/icon-512-maskable.png"],
  ["plugins/1ma-brand/assets/apple-touch-icon.png", "apps/app/public/apple-touch-icon.png"],
  ["plugins/1ma-brand/assets/favicon-16.png", "apps/app/public/favicon-16x16.png"],
  ["plugins/1ma-brand/assets/favicon-16.png", "apps/app/public/favicon-16x16-dark.png"],
  ["plugins/1ma-brand/assets/favicon-16.png", "apps/app/public/favicon-16x16-dev.png"],
  ["plugins/1ma-brand/assets/favicon-32.png", "apps/app/public/favicon-32x32.png"],
  ["plugins/1ma-brand/assets/favicon-32.png", "apps/app/public/favicon-32x32-dark.png"],
  ["plugins/1ma-brand/assets/favicon-32.png", "apps/app/public/favicon-32x32-dev.png"],
  ["plugins/1ma-brand/assets/icon.svg", "assets/bb-logo.svg"],
];

function parseArgs(argv) {
  const index = argv.indexOf("--out");
  if (index === -1 || !argv[index + 1]) {
    throw new Error(
      "usage: node desktop/scripts/prepare.mjs --out <empty directory> [--no-rebrand | [--update-rebrand-lock] [--update-registry-lock]] [--update-design-lock]",
    );
  }
  return {
    out: path.resolve(argv[index + 1]),
    rebrand: !argv.includes("--no-rebrand"),
    updateLock: argv.includes("--update-rebrand-lock"),
    updateDesignLock: argv.includes("--update-design-lock"),
    updateRegistryLock: argv.includes("--update-registry-lock"),
  };
}

const { out, rebrand, updateLock, updateDesignLock, updateRegistryLock } = parseArgs(
  process.argv.slice(2),
);
const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" });
const oneMaCommit = head.status === 0 ? head.stdout.trim() : "";
if (!/^[0-9a-f]{40}$/.test(oneMaCommit)) {
  throw new Error(`cannot read the 1ma commit to record in the provenance: ${head.stderr}`);
}
if (existsSync(out) && readdirSync(out).length > 0) {
  throw new Error(`${out} is not empty; prepare writes a fresh tree`);
}
mkdirSync(out, { recursive: true });

checkoutUpstream(out, upstream);
console.log(`bb ${upstream.tag} (${upstream.commit.slice(0, 7)}) checked out in ${out}`);

const { names: patches, failed } = applySeries(out, path.join(desktop, "patches"), console.log);
if (failed.length > 0) {
  throw new Error(
    `${failed.length} of ${patches.length} 1ma patches do not apply to bb ${upstream.tag}:\n${describeFailures(failed)}\nRebase them in a prepared tree (desktop/README.md).`,
  );
}
// The patch series ends here; the asset swap and the rebrand come on top and are
// never exported as patches.
git(out, ["branch", "1ma-patches"]);
checkPatchedRegistry(out);
console.log("bb's plugin component registry is up to date with the patched sources");
checkDesignInventory(out, { update: updateDesignLock });
console.log(
  updateDesignLock
    ? "wrote desktop/design/inventory.json; review its diff before committing"
    : "bb's corners and shadows match desktop/design/inventory.json",
);

for (const [from, to] of ASSETS) {
  const source = path.join(repo, from);
  const target = path.join(out, to);
  if (!existsSync(source)) throw new Error(`missing 1ma asset ${from}`);
  if (!existsSync(target)) throw new Error(`bb no longer has ${to}; update the asset map`);
  copyFileSync(source, target);
}
console.log(`replaced ${ASSETS.length} bb assets with 1ma assets`);
checkBrandMarks(
  out,
  loadRules(),
  readFileSync(path.join(repo, "plugins/1ma-brand/assets/icon.svg"), "utf8"),
  { update: updateLock },
);
console.log(
  updateLock
    ? "wrote desktop/rebrand/images.json; review its diff before committing"
    : "the shipped tree draws the 1ma mark, not bb's, and its images match desktop/rebrand/images.json",
);

let rebranded = null;
if (rebrand) {
  const {
    REBRAND_DIR,
    diffInventory,
    formatInventory,
    loadRules,
    rebrandTree,
    requireEveryRuleMatches,
    withOneMaCommit,
  } = await import("./rebrand.mjs");
  const rules = withOneMaCommit(loadRules(), oneMaCommit);
  const result = rebrandTree(out, rules, { write: true });
  requireEveryRuleMatches(result.unmatched);
  for (const { run, writes } of rules.derived) {
    if (!existsSync(path.join(out, run))) {
      throw new Error(`bb no longer has ${run}; update "derived" in desktop/rebrand/rules.json`);
    }
    const generated = spawnSync(process.execPath, [run], { cwd: out, encoding: "utf8" });
    if (generated.status !== 0) throw new Error(`${run} failed:\n${generated.stderr}`);
    console.log(`regenerated ${writes} from the renamed sources`);
  }
  pinRegistry(out, oneMaCommit);
  checkRegistry(out, { update: updateRegistryLock });
  console.log(
    updateRegistryLock
      ? "wrote desktop/registry/r; review its diff before committing"
      : `the plugin component registry matches desktop/registry/r; new plugins take it from 1ma ${oneMaCommit.slice(0, 7)}`,
  );
  const staged = [...result.changed, ...rules.derived.map(({ writes }) => writes), SCAFFOLD];
  const inventory = formatInventory(result.inventory);
  const lockPath = path.join(REBRAND_DIR, "inventory.json");
  if (updateLock) {
    writeFileSync(lockPath, inventory);
    console.log(`wrote ${path.relative(repo, lockPath)}; review its diff before committing`);
  } else {
    const { added, removed } = diffInventory(readFileSync(lockPath, "utf8"), inventory);
    if (added.length > 0 || removed.length > 0) {
      const lines = [...removed.map((line) => `- ${line}`), ...added.map((line) => `+ ${line}`)];
      throw new Error(
        `bb strings no longer match desktop/rebrand/inventory.json (${added.length} new or changed, ${removed.length} gone):\n${lines.slice(0, 60).join("\n")}\nReview them, adjust desktop/rebrand/rules.json if needed, and rerun prepare with --update-rebrand-lock.`,
      );
    }
  }
  if (result.changed.length > 0) {
    git(out, ["add", "--", ...staged]);
    git(out, [
      "commit",
      "--quiet",
      "--no-verify",
      "-m",
      "1ma: rename the product to 1ma in visible strings",
    ]);
  }
  rebranded = {
    files: result.changed.length,
    counts: result.counts,
    inventorySha256: createHash("sha256").update(inventory).digest("hex"),
  };
  console.log(
    `rebranded ${result.changed.length} files: ${result.counts.product} mentions and ${result.counts.command} commands became 1ma, ${result.counts.name} name references renamed; kept ${result.counts.package} npm package bins, ${result.counts.code} code spans, ${result.counts.cloud} bb cloud mentions, ${result.counts.identifier} identifiers`,
  );
}

const provenance = {
  upstream,
  patches,
  rebrand: rebranded,
  oneMaCommit,
};
writeFileSync(path.join(out, "1ma-provenance.json"), `${JSON.stringify(provenance, null, 2)}\n`);
console.log("wrote 1ma-provenance.json");
