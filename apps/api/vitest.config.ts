import { defineConfig } from "vitest/config";

export default defineConfig({
  // Test files share one database, so they must not run in parallel.
  test: { fileParallelism: false, testTimeout: 30_000 },
});
