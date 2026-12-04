import { defineConfig, devices } from "@playwright/test";

/** Its own port, so a dev server already on 5173 is never mistaken for this one. */
const port = 5179;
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
  webServer: {
    command: `pnpm dev --port ${port}`,
    port,
    reuseExistingServer: false,
  },
});
