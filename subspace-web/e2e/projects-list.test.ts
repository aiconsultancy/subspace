import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`the projects list in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("lists the projects with their progress", async ({ page }) => {
      await page.goto(`/projects${asAdmin}`);

      await expect(page).toHaveTitle("Projects · Subspace");
      await expect(
        page.getByRole("progressbar", { name: "Platform API issues done" }),
      ).toHaveAttribute("aria-valuetext", "3 of 21 done");
      await expect(
        page.getByRole("link", { name: "Mobile app" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("the projects list by keyboard", () => {
  test("scrolls the table and opens a project", async ({ page }) => {
    await page.goto(`/projects${asAdmin}`);

    const table = page.getByRole("region", { name: "Projects" });

    await expect(
      table.getByRole("link", { name: "Platform API" }),
    ).toBeVisible();
    await table.focus();
    await expect(table).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      table.getByRole("link", { name: "Platform API" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/\/projects\/PLAT$/u);
    await expect(page).toHaveTitle("Platform API · Subspace");
  });
});
