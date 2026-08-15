import { defineConfig } from "vitest/config";

/**
 * End-to-end suite: real HTTP against a real server process, backed by a real
 * throwaway Postgres. Separate from `vitest.config.ts` (the in-process unit and
 * concurrency proofs) because this one owns a server lifecycle.
 */
export default defineConfig({
  test: {
    include: ["test/e2e/**/*.e2e.test.ts"],
    globalSetup: ["test/e2e/support/global-setup.ts"],
    // The specs contend on shared inventory rows and one server process; run
    // files serially so suites can't reset each other's SKUs mid-flight.
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
