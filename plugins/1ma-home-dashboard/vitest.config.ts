import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { globalSetup: ["../../scripts/lib/test-temp-dir.mjs"] },
});
