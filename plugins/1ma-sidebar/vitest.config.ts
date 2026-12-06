import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    silent: "passed-only",
    name: "bb-plugin-1ma-sidebar",
    maxWorkers: 2,
    globalSetup: ["../../scripts/lib/test-temp-dir.mjs"],
    include: ["**/*.test.{ts,tsx}"],
    exclude: ["node_modules/**"],
  },
});
