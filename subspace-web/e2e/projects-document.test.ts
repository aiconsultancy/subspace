import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const architecture =
  "/projects/PLAT/documents/00000000-0000-4000-8000-000000000901?as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`a project document in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("shows the document and its trail", async ({ page }) => {
      await page.goto(architecture);

      await expect(page).toHaveTitle("Platform API architecture · Subspace");
      await expect(
        page.getByRole("article", { name: "Platform API architecture" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("a project document by keyboard", () => {
  test("goes back to the project from the trail", async ({ page }) => {
    await page.goto(architecture);

    const trail = page.getByRole("navigation", { name: "Breadcrumb" });

    await trail.getByRole("link", { name: "PLAT · Platform API" }).focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveTitle("Platform API · Subspace");
  });

  test("tells a viewer outside the project it is not found", async ({
    page,
  }) => {
    await page.goto(
      "/projects/MOB/documents/00000000-0000-4000-8000-000000000904?as=viewer&latency=0",
    );

    await expect(
      page.getByRole("heading", { name: "Document not found" }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Document · Subspace");
  });
});
