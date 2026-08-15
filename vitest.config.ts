import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // The end-to-end suite owns a server process and runs under its own config
    // (`vitest.e2e.config.ts`, via `npm run test:e2e`); the browser specs in
    // test/ui are Playwright's (`npm run test:ui`) and must not be collected
    // here — Vitest's default glob would otherwise pick up `*.spec.ts`.
    exclude: ["**/node_modules/**", "test/e2e/**", "test/ui/**"],
    // The concurrency tests spin up real Postgres connections and contend on
    // hot rows; give them room and run test files serially so two suites don't
    // fight over the same seeded inventory.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
