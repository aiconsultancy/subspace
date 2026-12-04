import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

async function expectClosed(page: Page) {
  await expect(
    page.getByRole("heading", { level: 2, name: "You can’t see this page" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { level: 1, name: "Administration" }),
  ).toBeVisible();
  await expect(
    page.getByText(
      "Only Subspace administrators manage people and initiative access. Administrators are set outside this app.",
    ),
  ).toBeVisible();
  await expect(page).toHaveTitle("Administration · Subspace");
  // The rail offers no administration to someone who is not an administrator.
  await expect(page.getByRole("list", { name: "Admin" })).toHaveCount(0);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`No access in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("closes People to a contributor", async ({ page }) => {
      await page.goto("/admin/people?as=contributor&latency=0");
      await expectClosed(page);
      await expect(page).toHaveURL(/\/admin\/people/u);

      await expectNoViolations(page);
    });

    test("closes Initiatives and access to a viewer", async ({ page }) => {
      await page.goto("/admin/access?as=viewer&latency=0");
      await expectClosed(page);
      await expect(page).toHaveURL(/\/admin\/access/u);

      await expectNoViolations(page);
    });
  });
}

test("goes to My issues from the keyboard", async ({ page }) => {
  await page.goto("/admin/people?as=contributor&latency=0");
  await expectClosed(page);

  const link = page.getByRole("link", { name: "Go to My issues" });

  await link.focus();
  await expect(link).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/issues\/mine/u);
  await expect(
    page.getByRole("heading", { level: 1, name: "My issues" }),
  ).toBeVisible();
});
