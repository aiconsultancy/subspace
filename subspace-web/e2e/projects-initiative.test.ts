import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const platform = "00000000-0000-4000-8000-000000000101";
const page1 = `/projects?initiative=${platform}&as=admin&latency=0`;

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`an initiative's page in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("shows its projects, sub-initiatives and updates", async ({
      page,
    }) => {
      await page.goto(page1);

      await expect(page).toHaveTitle("Platform launch · Subspace");
      await expect(
        page.getByRole("link", { name: "Developer portal · no projects yet" }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", {
          level: 3,
          name: "Thursday 3 December 2026",
        }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("an initiative's updates by keyboard", () => {
  test("folds a briefing and loads older ones", async ({ page }) => {
    await page.goto(page1);

    const updates = page.getByRole("list", { name: "Updates" });

    await expect(updates.getByRole("listitem")).toHaveCount(10);

    const newest = updates.locator("summary").first();

    await newest.focus();
    await page.keyboard.press("Enter");
    await expect(updates.locator("details").first()).not.toHaveAttribute(
      "open",
      "",
    );

    await page.getByRole("button", { name: "Show older updates" }).focus();
    await page.keyboard.press("Enter");

    await expect(updates.getByRole("listitem")).toHaveCount(13);
    await expect(updates.locator("summary").nth(10)).toBeFocused();
  });

  test("follows a sub-initiative and back up its trail", async ({ page }) => {
    await page.goto(page1);

    await page
      .getByRole("link", { name: "Developer portal · no projects yet" })
      .focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveTitle("Developer portal · Subspace");

    const trail = page.getByRole("navigation", { name: "Breadcrumb" });

    await trail.getByRole("link", { name: "Platform launch" }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveTitle("Platform launch · Subspace");
  });
});
