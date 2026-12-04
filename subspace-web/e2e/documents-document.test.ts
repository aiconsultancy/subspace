import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`an issue document in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("shows the latest revision with its reviews and approval", async ({
      page,
    }) => {
      await page.goto(`/documents/PLAT-DOC-4?${asAdmin}`);

      await expect(page).toHaveTitle("PLAT-DOC-4 · Subspace");
      await expect(
        page.getByText("The required reviews for revision 5 are met."),
      ).toBeVisible();
      await expect(
        page.getByRole("link", { name: "D-00041-PLAT" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("shows an older revision with its notice", async ({ page }) => {
      await page.goto(`/documents/PLAT-DOC-4?revision=3&${asAdmin}`);

      await expect(
        page.getByText("This is revision 3. The latest is revision 5."),
      ).toBeVisible();
      await expect(
        page.getByText("Revision 3 is missing 1 required review."),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("an issue document by keyboard", () => {
  test("moves between revisions and back to the latest", async ({ page }) => {
    await page.goto(`/documents/PLAT-DOC-4?${asAdmin}`);

    const revisions = page.getByRole("complementary", { name: "Revisions" });

    await revisions.getByRole("link", { name: "Revision 3" }).focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/revision=3/u);
    await expect(
      revisions.getByRole("link", { name: "Revision 3" }),
    ).toHaveAttribute("aria-current", "page");

    await page.getByRole("link", { name: "Read revision 5" }).focus();
    await page.keyboard.press("Enter");

    await expect(page).not.toHaveURL(/revision=/u);
    await expect(
      page.getByText("The required reviews for revision 5 are met."),
    ).toBeVisible();
  });

  test("says when a revision is not available", async ({ page }) => {
    await page.goto(`/documents/PLAT-DOC-4?revision=abc&${asAdmin}`);

    await expect(
      page.getByRole("heading", { name: "Revision abc isn’t available" }),
    ).toBeVisible();
    await page
      .getByRole("link", { name: "Read revision 5, the latest" })
      .focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { level: 2, name: /Session storage design/u }),
    ).toBeVisible();
  });
});
