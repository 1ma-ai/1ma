import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "yaml";

const helper = fileURLToPath(new URL("./test-temp-dir.mjs", import.meta.url));

const scripts = (directory) =>
  JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8")).scripts ?? {};

// The test commands of a repository: the `test` script of every workspace
// package and the root's `test:scripts`.
export function testCommands(root) {
  const workspace = parse(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8"));
  const packages = workspace.packages.flatMap((pattern) =>
    pattern.endsWith("/*")
      ? readdirSync(path.join(root, pattern.slice(0, -2))).map((name) =>
          path.join(root, pattern.slice(0, -2), name),
        )
      : [path.join(root, pattern)],
  );
  return [
    ...packages
      .filter((directory) => existsSync(path.join(directory, "package.json")))
      .map((directory) => ({
        directory,
        name: `${path.relative(root, directory)} test`,
        command: scripts(directory).test,
      })),
    { directory: root, name: "test:scripts", command: scripts(root)["test:scripts"] },
  ].filter(({ command }) => command !== undefined);
}

// Why a test command would leave its temporary files behind, or null.
export async function withoutOwnTempDir({ directory, command }) {
  if (command.startsWith("vitest ")) {
    const configName = /--config\s+(\S+)/u.exec(command)?.[1] ?? "vitest.config.ts";
    const { default: config } = await import(pathToFileURL(path.join(directory, configName)).href);
    const setups = [config.test?.globalSetup ?? []].flat();
    return setups.some((entry) => path.resolve(directory, entry) === helper)
      ? null
      : `${configName} must list ${path.relative(directory, helper)} in test.globalSetup`;
  }
  const [node, wrapper] = command.split(/\s+/u);
  return node === "node" && wrapper !== undefined && path.resolve(directory, wrapper) === helper
    ? null
    : `must start with node ${path.relative(directory, helper)}: ${command}`;
}
