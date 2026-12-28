import { expect, test } from "@playwright/test";

/** Signed in at once as the mock administrator, with no mock latency. */
const asAdmin = "?as=admin&latency=0";

test.describe("the app shell", () => {
  test("opens Needs you inside the shell, in the dark theme", async ({
    page,
  }) => {
    await page.goto(`/${asAdmin}`);

    await expect(page).toHaveTitle("Home · Subspace");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/u);
    await expect(
      page.getByRole("navigation", { name: "Main menu" }),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 1, name: "Needs you" }),
    ).toBeVisible();
    expect(new URL(page.url()).pathname).toBe("/");

    await page
      .getByRole("banner")
      .getByRole("link", { name: "My issues" })
      .click();
    await expect(page).toHaveURL(/\/issues\/mine$/u);
    await expect(page).toHaveTitle("My issues · Subspace");

    await page.getByRole("link", { name: "Subspace", exact: true }).click();
    await expect(
      page.getByRole("heading", { level: 1, name: "Needs you" }),
    ).toBeVisible();
  });

  test("keeps dark even when the system prefers light", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`/issues/mine${asAdmin}`);

    await expect(page.locator("html")).toHaveClass(/\bdark\b/u);
  });

  test("applies a stored light theme before the app starts", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      globalThis.localStorage.setItem("subspace.theme", "light");
    });
    await page.goto(`/issues/mine${asAdmin}`);

    await expect(page.locator("html")).toHaveClass(/\blight\b/u);
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/u);
  });

  test("moves between pages from the rail", async ({ page }) => {
    await page.goto(`/issues/mine${asAdmin}`);
    await page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("link", { name: "Projects" })
      .click();

    await expect(page).toHaveURL(/\/projects$/u);
    await expect(page).toHaveTitle("Projects · Subspace");
  });

  test("asks someone signed out to sign in, then returns them", async ({
    page,
  }) => {
    await page.goto("/decisions?latency=0");

    await expect(page).toHaveURL(/\/sign-in\?returnUrl=/u);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    await expect(page).toHaveURL(/\/decisions\?latency=0$/u);
    await expect(page).toHaveTitle("Decisions · Subspace");
  });
});
