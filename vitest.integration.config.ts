import { defineConfig } from "vitest/config";

// Runs the built binary against a live server. Needs WF_TEST_URL and WF_TEST_PASSWORD.
export default defineConfig({
  test: {
    include: ["test/integration/**/*.test.ts"],
    testTimeout: 60_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
