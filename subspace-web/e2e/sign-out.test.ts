import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

function accountButton(page: Page) {
  return page.getByRole("button", { name: /^Account:/u });
}

async function signOut(page: Page) {
  await accountButton(page).click();
  await page
    .getByRole("group", { name: "Account" })
    .getByRole("button", { name: "Sign out" })
    .click();
}

test("a tab signed out from another tab stays signed out after a reload", async ({
  page,
}) => {
  await page.goto("/issues/mine?as=admin&latency=0");
  await expect(accountButton(page)).toBeVisible();

  // A tab opened from this one starts with a copy of its session storage.
  const [other] = await Promise.all([
    page.context().waitForEvent("page"),
    page.evaluate(`window.open("/issues/mine?latency=0")`),
  ]);

  await expect(accountButton(other)).toBeVisible();

  // The other tab signs out, and then someone else signs in there.
  await signOut(other);
  await other.goto("/issues/mine?as=viewer&latency=0");
  await expect(accountButton(other)).toBeVisible();

  await expect(page).toHaveURL(/\/sign-in\b/u);
  await expect(
    page.getByText("You were signed out in another tab of this browser."),
  ).toBeVisible();

  await page.reload();

  await expect(
    page.getByRole("button", { name: "Sign in", exact: true }),
  ).toBeVisible();
  await expect(accountButton(page)).toHaveCount(0);
});
