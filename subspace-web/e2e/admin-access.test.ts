import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const access = "/admin/access?as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

async function openPayments(page: Page) {
  await page.goto(access);
  await page.getByRole("button", { name: /^Payments/u }).click();
  await expect(
    page.getByRole("region", { name: "Members of Payments" }),
  ).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`Initiatives and access in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openPayments(page);
      await expect(page).toHaveTitle("Initiatives and access · Subspace");

      await expectNoViolations(page);
    });

    test("has no violations with Add person open", async ({ page }) => {
      await openPayments(page);
      await page.getByRole("button", { name: "Add person" }).click();
      await expect(
        page.getByRole("dialog", { name: "Give access" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations in one column", async ({ page }) => {
      await page.setViewportSize({ width: 600, height: 900 });
      await openPayments(page);

      await expectNoViolations(page);
    });
  });
}

test.describe("Initiatives and access by keyboard", () => {
  test("chooses an initiative from the tree", async ({ page }) => {
    await page.goto(access);

    const mobile = page.getByRole("button", { name: /^Mobile client/u });

    await expect(mobile).toHaveAttribute("aria-pressed", "true");
    await mobile.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("button", { name: /^Payments/u }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/initiative=/u);
    await expect(
      page.getByRole("heading", { level: 2, name: "Payments" }),
    ).toBeVisible();
  });

  test("removes a role after confirming", async ({ page }) => {
    await openPayments(page);

    const members = page.getByRole("region", { name: "Members of Payments" });

    await members.getByRole("button", { name: "Remove Noor Haddad" }).focus();
    await page.keyboard.press("Enter");
    await expect(
      members.getByRole("button", { name: "Remove", exact: true }),
    ).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(
      page.getByText(
        "Noor Haddad is now a viewer in Payments, from Platform launch.",
      ),
    ).toBeVisible();
    await expect(
      members.getByRole("button", { name: "Set a role here for Noor Haddad" }),
    ).toBeVisible();
  });

  test("changes a role from its select", async ({ page }) => {
    await openPayments(page);

    const role = page.getByRole("combobox", { name: "Role for Noor Haddad" });

    await role.focus();
    await role.selectOption("viewer");
    await expect(
      page.getByText("Noor Haddad is now a viewer in Payments."),
    ).toBeVisible();
  });

  test("works in organisation mode", async ({ page }) => {
    await page.goto("/admin/access?as=admin&latency=0&api=organisation");
    await expect(
      page.getByRole("heading", { level: 2, name: "Mobile client" }),
    ).toBeVisible();
    await expect(
      page.getByRole("region", { name: "Members of Mobile client" }),
    ).toBeVisible();
  });
});
