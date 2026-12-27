import { defineConfig, devices } from "@playwright/test";

/**
 * Its own port, so a dev server already on 5173 is never mistaken for this one. `E2E_PORT`
 * overrides it when several checkouts run their end-to-end tests at once.
 */
const port = Number(process.env["E2E_PORT"] ?? "5179");

/** The demo's static host, far enough from `port` for two checkouts' ports to differ by one. */
const demoPort = port + 1000;
const demoBase = "/subspace/demo/";
const demoTest = "demo.test.ts";
const ci = process.env["CI"] === "true";

export default defineConfig({
  testDir: "./e2e",
  forbidOnly: ci,
  retries: ci ? 1 : 0,
  reporter: ci ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: `http://localhost:${port}`,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      testIgnore: demoTest,
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "demo",
      testMatch: demoTest,
      fullyParallel: true,
      use: {
        ...devices["Desktop Chrome"],
        baseURL: `http://localhost:${demoPort}${demoBase}`,
      },
    },
  ],
  webServer: [
    // The in-browser mock API: the tests need no API server.
    {
      command: `pnpm dev:mock --port ${port}`,
      port,
      reuseExistingServer: false,
    },
    {
      command: `pnpm build:demo && node scripts/serve-demo.ts --port ${demoPort}`,
      env: { SUBSPACE_DEMO_BASE: demoBase },
      port: demoPort,
      reuseExistingServer: false,
    },
  ],
});
