import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pluginId as pluginIdFromPackageName } from "./lib/plugin-id.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function readJson(relativePath) {
  return JSON.parse(await readFile(path.join(root, relativePath), "utf8"));
}

const errors = [];
const collection = await readJson(".bb/plugins.json");
const marketplace = await readJson("marketplace/marketplace.json");

const manifests = new Map();
const entryResults = await Promise.all(
  collection.plugins.map(async (entry) => {
    if (!entry.source.startsWith("./")) {
      return { entry, error: `collection entry ${entry.name}: source must start with ./` };
    }
    const manifestPath = path.join(root, entry.source, "package.json");
    if (!existsSync(manifestPath)) {
      return {
        entry,
        error: `collection entry ${entry.name}: ${entry.source}/package.json is missing`,
      };
    }
    return { entry, manifest: JSON.parse(await readFile(manifestPath, "utf8")) };
  }),
);
for (const { entry, manifest, error } of entryResults) {
  if (error !== undefined) {
    errors.push(error);
    continue;
  }
  if (!manifest.bb?.server) errors.push(`${entry.source}: manifest has no bb.server entry`);
  if (!manifest.bb?.name || !manifest.bb?.description) {
    errors.push(`${entry.source}: manifest needs bb.name and bb.description`);
  }
  if (!manifest.engines?.bbPluginSdk) {
    errors.push(`${entry.source}: manifest needs engines.bbPluginSdk`);
  }
  for (const field of ["dependencies", "devDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
      if (String(spec).startsWith("workspace:")) {
        errors.push(
          `${entry.source}: ${field}.${name} uses workspace:, bb installs plugins with plain npm`,
        );
      }
    }
  }
  manifests.set(entry.source.replace(/^\.\//, ""), manifest);
}

if (
  marketplace.schemaVersion === 2 &&
  marketplace.$schema !== "https://getbb.app/schemas/marketplace-v2.schema.json"
) {
  errors.push("marketplace: schemaVersion 2 requires the marketplace-v2 $schema URL");
}
for (const plugin of marketplace.plugins) {
  const iconUrl = plugin.icon?.url;
  if (typeof iconUrl !== "string" || iconUrl.length === 0) {
    errors.push(`marketplace ${plugin.id}: icon.url is required by bb`);
  } else if (iconUrl.startsWith("./") && !existsSync(path.join(root, "marketplace", iconUrl))) {
    errors.push(`marketplace ${plugin.id}: icon ${iconUrl} does not exist next to the manifest`);
  }

  const git = plugin.source?.git;
  if (!git) {
    errors.push(`marketplace ${plugin.id}: only git sources are expected in this repository`);
    continue;
  }
  const manifest = manifests.get(git.subdir);
  if (!manifest) {
    errors.push(`marketplace ${plugin.id}: subdir ${git.subdir} is not in .bb/plugins.json`);
    continue;
  }
  const expectedId = pluginIdFromPackageName(manifest.name);
  if (plugin.id !== expectedId) {
    errors.push(`marketplace ${plugin.id}: package ${manifest.name} yields id ${expectedId}`);
  }
  const expectedPrefix = `${path.basename(git.subdir)}/`;
  if (git.tagPrefix !== expectedPrefix) {
    errors.push(`marketplace ${plugin.id}: tagPrefix should be ${expectedPrefix}`);
  }
  const major = Number.parseInt(String(manifest.version).split(".")[0] ?? "", 10);
  const expectedRange = `^${major}`;
  if (git.range !== expectedRange) {
    errors.push(
      `marketplace ${plugin.id}: range ${git.range} should be ${expectedRange}; bb keeps the range chosen at install time, so a narrower one strands installed copies on old releases`,
    );
  }
}

// The texts the app shows on a plugin's listing are in English (owner,
// 10.12.2026), and they call the terminal command 1ma (AGENTS.md).
const listingTexts = [
  ["marketplace", marketplace.description],
  ...marketplace.plugins.map((plugin) => [`marketplace ${plugin.id}`, plugin.description]),
];
for (const [dir, manifest] of manifests) {
  listingTexts.push([`${dir}: description`, manifest.description]);
  listingTexts.push([`${dir}: bb.description`, manifest.bb?.description]);
  const overviewPath = path.join(root, dir, "PLUGIN_OVERVIEW.md");
  if (!existsSync(overviewPath)) continue;
  const overview = await readFile(overviewPath, "utf8");
  listingTexts.push([`${dir}/PLUGIN_OVERVIEW.md`, overview]);
  if (/`bb [a-z]|\bbb-cli\b/.test(overview)) {
    errors.push(`${dir}/PLUGIN_OVERVIEW.md: the terminal command and its skill are called 1ma`);
  }
}
for (const [where, text] of listingTexts) {
  if (/\p{Script=Cyrillic}/u.test(text ?? ""))
    errors.push(`${where}: listing text is not in English`);
}

if (errors.length > 0) {
  console.error("marketplace check failed:");
  for (const error of errors) console.error(`  - ${error}`);
  process.exit(1);
}
console.log(
  `marketplace check passed: ${marketplace.plugins.length} plugins, ${manifests.size} collection entries`,
);
