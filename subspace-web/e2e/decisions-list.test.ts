import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

function rows(page: Page) {
  return page.getByRole("list", { name: "Decisions" }).getByRole("listitem");
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`the decisions log in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await page.goto(`/decisions?${asAdmin}`);
      await expect(rows(page)).toHaveCount(6);
      await expect(
        page.getByRole("button", { name: "Proposed 6", pressed: true }),
      ).toBeVisible();
      await expect(page).toHaveTitle(/^Decisions/u);

      await expectNoViolations(page);
    });

    test("has no violations for a viewer or when nothing matches", async ({
      page,
    }) => {
      await page.goto(`/decisions?as=viewer&latency=0`);
      await expect(page.getByText(/You can view/u)).toBeVisible();
      await expectNoViolations(page);

      await page.goto(`/decisions?q=nothing-like-this&${asAdmin}`);
      await expect(
        page.getByRole("heading", { name: "No decisions match" }),
      ).toBeVisible();
      await expectNoViolations(page);
    });
  });
}

test("keeps the filter tools on one line on a wide screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/decisions?${asAdmin}`);

  const project = await page
    .getByRole("combobox", { name: "Project" })
    .boundingBox();

  const search = await page
    .getByRole("searchbox", { name: "Search decisions" })
    .boundingBox();

  expect(search?.y).toBe(project?.y);
});

test.describe("the decisions log by keyboard", () => {
  test("changes tab, filters and opens a decision", async ({ page }) => {
    await page.goto(`/decisions?${asAdmin}`);
    await expect(rows(page)).toHaveCount(6);

    await page.getByRole("button", { name: /^All \d+$/u }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/status=all/u);
    await expect(rows(page)).toHaveCount(50);

    await page.getByRole("button", { name: "Show more" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("button", { name: "Show more" })).toBeHidden();

    const search = page.getByRole("searchbox", { name: "Search decisions" });

    await search.focus();
    await page.keyboard.type("cursors");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/q=cursors/u);

    const link = page.getByRole("link", { name: /^D-\d{5}-[A-Z]+: /u }).first();

    await link.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/decisions\/D-\d{5}-[A-Z]+/u);
  });

  test("keeps the filters in the address for the back button", async ({
    page,
  }) => {
    await page.goto(`/decisions?${asAdmin}`);
    await expect(rows(page)).toHaveCount(6);

    await page.getByLabel("Project").selectOption("MOB");
    await expect(page).toHaveURL(/project=MOB/u);
    await expect(rows(page)).toHaveCount(2);

    await page.goBack();
    await expect(rows(page)).toHaveCount(6);
  });

  test("serves today's API without the lifecycle", async ({ page }) => {
    await page.goto(`/decisions?api=today&${asAdmin}`);
    await expect(rows(page)).toHaveCount(6);
    await expect(
      page.getByRole("button", { name: "Assigned to me" }),
    ).toBeHidden();
    await expect(page.getByText("No primary issue")).toHaveCount(0);
  });
});
