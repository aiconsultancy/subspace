import { expect, test } from "@playwright/test";

test.describe("the app shell", () => {
  test("opens My issues inside the shell, in the dark theme", async ({
    page,
  }) => {
    await page.goto("/");

    await expect(page).toHaveURL(/\/issues\/mine$/u);
    await expect(page).toHaveTitle("My issues · Subspace");
    await expect(page.locator("html")).toHaveClass(/\bdark\b/u);
    await expect(page.getByRole("navigation", { name: "Main" })).toBeVisible();
    await expect(
      page.getByRole("heading", { level: 1, name: "My issues" }),
    ).toBeVisible();
  });

  test("keeps dark even when the system prefers light", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/issues/mine");

    await expect(page.locator("html")).toHaveClass(/\bdark\b/u);
  });

  test("applies a stored light theme before the app starts", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      globalThis.localStorage.setItem("subspace.theme", "light");
    });
    await page.goto("/issues/mine");

    await expect(page.locator("html")).toHaveClass(/\blight\b/u);
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/u);
  });

  test("moves between pages from the rail", async ({ page }) => {
    await page.goto("/issues/mine");
    await page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Projects" })
      .click();

    await expect(page).toHaveURL(/\/projects$/u);
    await expect(page).toHaveTitle("Projects · Subspace");
  });
});
