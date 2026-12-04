import { defineConfig, devices } from "@playwright/test";

/**
 * Its own port, so a dev server already on 5173 is never mistaken for this one. `E2E_PORT`
 * overrides it when several checkouts run their end-to-end tests at once.
 */
const port = Number(process.env["E2E_PORT"] ?? "5179");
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
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  // The in-browser mock API: the tests need no API server.
  webServer: {
    command: `pnpm dev:mock --port ${port}`,
    port,
    reuseExistingServer: false,
  },
});
