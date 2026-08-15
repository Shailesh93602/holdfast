import { defineConfig, devices } from "@playwright/test";

/**
 * Browser checks for the one page a human actually looks at: the landing page
 * the live URL serves. It is rendered by the API process itself (see the `/`
 * route in src/server.ts), so the config boots that same server.
 */

const PORT = Number(process.env.E2E_PORT ?? 3201);
const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? "postgresql://localhost:5432/holdfast_e2e";

export default defineConfig({
  testDir: "./test/ui",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["github"], ["list"]] : [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
  ],
  globalSetup: "./test/ui/global-setup.ts",
  webServer: {
    command: "npx tsx src/server.ts",
    url: `http://127.0.0.1:${PORT}/healthz`,
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: {
      DATABASE_URL,
      PORT: String(PORT),
      RUN_MIGRATIONS_ON_BOOT: "true",
      SEED_ON_BOOT: "true",
    },
  },
});
