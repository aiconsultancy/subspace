import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

async function open(page: Page, identifier: string, query = asAdmin) {
  await page.goto(`/decisions/${identifier}?${query}`);
  await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`a decision in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no violations on a proposal, with an editor open", async ({
      page,
    }) => {
      await open(page, "D-00042-PLAT");
      await expect(page).toHaveTitle(/^D-00042-PLAT/u);
      await expect(page.getByText("History")).toBeVisible();
      await expectNoViolations(page);

      await page
        .getByRole("button", { name: "Set primary issue" })
        .press("Enter");
      await expect(page.getByLabel("Primary issue")).toBeFocused();
      await expectNoViolations(page);
    });

    test("has no violations on answered, approval and missing decisions", async ({
      page,
    }) => {
      await open(page, "D-00038-PLAT");
      await expect(page.getByText("Changed status and notes")).toBeVisible();
      await expectNoViolations(page);

      await open(page, "D-00041-PLAT");
      await expectNoViolations(page);

      await page.goto(`/decisions/D-09999-PLAT?${asAdmin}`);
      await expect(
        page.getByRole("heading", { name: "Decision not found" }),
      ).toBeVisible();
      await expectNoViolations(page);
    });

    test("has no violations for a viewer", async ({ page }) => {
      await open(page, "D-00031-PLAT", "as=viewer&latency=0");
      await expect(
        page.getByText("This decision was superseded."),
      ).toBeVisible();
      await expectNoViolations(page);
    });
  });
}

test.describe("a decision by keyboard", () => {
  test("answers with the arrow keys and moves to the outcome", async ({
    page,
  }) => {
    await open(page, "D-00042-PLAT");

    await page.getByRole("radio", { name: /Expire after 30 days/u }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("radio", { name: /Rotate on demand only/u }),
    ).toBeChecked();

    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Comment (optional)")).toBeFocused();
    await page.keyboard.type("Fine for now.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Second line.");

    await page.getByRole("button", { name: "Answer" }).press("Enter");
    await expect(
      page.getByRole("heading", {
        name: "You answered: Rotate on demand only",
      }),
    ).toBeFocused();
  });

  test("opens and cancels an editor, returning focus", async ({ page }) => {
    await open(page, "D-00042-PLAT");

    const opener = page.getByRole("button", { name: "Change assignment" });

    await opener.press("Enter");
    await expect(page.getByLabel("Assign to")).toBeFocused();
    await page.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(opener).toBeFocused();

    await page
      .getByRole("button", { name: "Withdraw proposal" })
      .press("Enter");
    await expect(page.getByLabel("Reason for withdrawal")).toBeFocused();
    await page.keyboard.type("Overtaken.");
    await page
      .getByRole("button", { name: "Confirm withdrawal" })
      .press("Enter");
    await expect(
      page.getByRole("heading", { name: "Proposal withdrawn" }),
    ).toBeFocused();
  });

  test("serves today's API without the lifecycle", async ({ page }) => {
    await open(page, "D-00040-PLAT", `api=today&${asAdmin}`);

    await expect(page.getByRole("button", { name: "Accept" })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Change assignment" }),
    ).toBeHidden();
    await expect(page.getByText("Assigned to")).toBeHidden();
  });
});
