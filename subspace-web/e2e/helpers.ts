/** Steps the end-to-end tests share. */
import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";

import type { Page } from "@playwright/test";

/** The page has no accessibility violations axe can find. */
export async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

/** Signs out from the account menu. */
export async function signOut(page: Page) {
  await page.getByRole("button", { name: /^Account:/u }).click();
  await page
    .getByRole("group", { name: "Account" })
    .getByRole("button", { name: "Sign out" })
    .click();
}
