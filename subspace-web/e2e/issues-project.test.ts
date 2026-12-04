import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

async function openProject(page: Page, query = "&project=PLAT") {
  await page.goto(`/issues${asAdmin}${query}`);
  await expect(page.getByText("Live updates for the web app")).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`project issues in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openProject(page);

      await expectNoViolations(page);
    });

    test("has no violations for a viewer", async ({ page }) => {
      await page.goto("/issues?as=viewer&latency=0&project=PLAT");
      await expect(page.getByText(/You can view Platform API/u)).toBeVisible();
      await expect(
        page.getByText("Live updates for the web app"),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("project issues by keyboard", () => {
  test("changes view and project", async ({ page }) => {
    await openProject(page);

    await page.getByRole("button", { name: "Backlog" }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/view=backlog/u);
    await expect(
      page.getByText("Search across issues and decisions"),
    ).toBeVisible();

    await page.getByRole("combobox", { name: "Project" }).selectOption("MOB");
    await expect(page).toHaveURL(/project=MOB/u);
    await expect(
      page.getByText("Tell people what is waiting to sync"),
    ).toBeVisible();
  });

  test("folds a closed group and unfolds it", async ({ page }) => {
    await openProject(page, "&project=PLAT&view=all");

    const cancelled = page.locator("summary", { hasText: "Cancelled" });

    await expect(page.getByRole("link", { name: /PLAT-15/u })).toBeHidden();
    await cancelled.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("link", { name: /PLAT-15/u })).toBeVisible();
  });

  test("hides sub-issues and says how many", async ({ page }) => {
    await openProject(page);
    await page.getByRole("button", { name: "Hide sub-issues" }).click();

    await expect(
      page.getByText(/matching sub-issues are hidden/u),
    ).toBeVisible();
    await page.getByRole("button", { name: "Show sub-issues" }).first().click();
    await expect(page.getByRole("link", { name: /PLAT-31/u })).toBeVisible();
  });
});
