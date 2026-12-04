import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

/** Waits for the drawer's opening animation, which axe would measure half-done. */
async function settled(dialog: Locator) {
  await dialog.evaluate(async (element) => {
    await Promise.all(
      element
        .getAnimations({ subtree: true })
        .map(
          async (animation: { readonly finished: Promise<unknown> }) =>
            animation.finished,
        ),
    );
  });
}

async function openDrawer(page: Page, query = "") {
  await page.goto(`/decisions?${query}${asAdmin}`);
  await page.getByRole("button", { name: "Log a decision" }).click();

  const dialog = page.getByRole("dialog", { name: "Log a decision" });

  await expect(dialog).toBeVisible();
  await settled(dialog);

  return dialog;
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`Log a decision in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations, with errors shown", async ({
      page,
    }) => {
      const dialog = await openDrawer(page);

      await expectNoViolations(page);

      // By keyboard: a hovered button is mid-transition when axe measures it.
      await dialog.getByRole("button", { name: "Log decision" }).press("Enter");
      await expect(
        dialog.getByText("Check the highlighted fields."),
      ).toBeVisible();
      await expectNoViolations(page);

      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(
        dialog.getByText("Discard this decision? What you entered is lost."),
      ).toBeHidden();
    });
  });
}

test.describe("Log a decision by keyboard", () => {
  test("fills the form and opens the new decision", async ({ page }) => {
    const dialog = await openDrawer(page, "project=PLAT&");

    await expect(dialog.getByLabel("Project")).toHaveValue(/.+/u);
    await dialog.getByLabel("Title").focus();
    await page.keyboard.type("Use one queue for jobs");
    await dialog.getByLabel("Decision", { exact: true }).focus();
    await page.keyboard.type("One queue for all background jobs.");
    await dialog.getByLabel("Link or reference").focus();
    await page.keyboard.type("Planning call, 1 December");
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/\/decisions\/D-00043-PLAT/u);
    await expect(dialog).toBeHidden();
  });

  test("asks before Escape drops a draft", async ({ page }) => {
    const dialog = await openDrawer(page);

    await dialog.getByLabel("Title").focus();
    await page.keyboard.type("Draft");
    await page.keyboard.press("Escape");

    await expect(
      dialog.getByText("Discard this decision? What you entered is lost."),
    ).toBeVisible();
    await expect(
      dialog.getByRole("button", { name: "Keep editing" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog.getByLabel("Title")).toHaveValue("Draft");

    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "Discard" }).focus();
    await page.keyboard.press("Enter");
    await expect(dialog).toBeHidden();
  });
});
