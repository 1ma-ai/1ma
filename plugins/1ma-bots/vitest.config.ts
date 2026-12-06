import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
    dedupe: ["react", "react-dom"],
  },
  test: { maxWorkers: 2, globalSetup: ["../../scripts/lib/test-temp-dir.mjs"] },
});
