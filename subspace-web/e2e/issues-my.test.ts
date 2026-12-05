import { expect, test } from "@playwright/test";

import {
  expectHeldOpen,
  expectNoViolations,
  expectTheme,
  settled,
} from "./helpers.ts";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";

async function openMyIssues(page: Page, query = "") {
  await page.goto(`/issues/mine${asAdmin}${query}`);
  await expect(
    page.getByText("Refresh open lists when a watched project changes"),
  ).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`My issues in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openMyIssues(page);
      await expectTheme(page, theme);

      await expectNoViolations(page);
    });

    test("has no violations with the filters and New issue open", async ({
      page,
    }) => {
      await openMyIssues(page);
      await page.getByRole("button", { name: /^Filters/u }).click();
      await expect(
        page.getByRole("combobox", { name: "Priority" }),
      ).toBeVisible();
      await expectNoViolations(page);

      await page.getByRole("button", { name: "New issue" }).click();
      await expect(
        page.getByRole("dialog", { name: "New issue" }),
      ).toBeVisible();
      await expectNoViolations(page);
    });

    test("opens a viewer's first tab with issues, read only", async ({
      page,
    }) => {
      await page.goto("/issues/mine?as=viewer&latency=0");

      await expect(page.getByRole("note")).toContainText(
        "You can view Platform launch.",
      );
      await expect(
        page.getByRole("button", { name: /^Following/u }),
      ).toHaveAttribute("aria-pressed", "true");
      await expect(
        page.getByText("Search across issues and decisions"),
      ).toBeVisible();
      await expect(page.getByRole("button", { name: "New issue" })).toHaveCount(
        0,
      );
      await expectNoViolations(page);
    });
  });
}

test.describe("My issues by keyboard", () => {
  test("switches tab and opens an issue", async ({ page }) => {
    await openMyIssues(page);

    const owned = page.getByRole("button", { name: /^I own/u });

    await owned.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/tab=owned/u);
    await expect(owned).toHaveAttribute("aria-pressed", "true");

    const row = page.getByRole("link", { name: /PLAT-40/u });

    await row.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/issues\/PLAT-40/u);
  });

  test("opens New issue, starts in Title and closes with Escape", async ({
    page,
  }) => {
    await openMyIssues(page);

    const button = page.getByRole("button", { name: "New issue" });

    await button.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Title" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "New issue" })).toBeHidden();
    await expect(button).toBeFocused();
  });

  test("asks, in place, before Escape or a click outside drops a draft", async ({
    page,
  }) => {
    await openMyIssues(page);
    await page.getByRole("button", { name: "New issue" }).click();

    const dialog = page.getByRole("dialog", { name: "New issue" });

    await settled(dialog);
    await dialog.getByRole("textbox", { name: "Title" }).fill("Draft issue");
    await page.keyboard.press("Escape");
    await expectHeldOpen(dialog);

    await page.keyboard.press("Enter");
    await page.mouse.click(100, 360);
    await expectHeldOpen(dialog);

    await dialog.getByRole("button", { name: "Discard" }).click();
    await expect(dialog).toBeHidden();
  });

  test("sets and clears a filter from the Filters panel", async ({ page }) => {
    await openMyIssues(page);

    const filters = page.getByRole("button", { name: /^Filters/u });

    await filters.focus();
    await page.keyboard.press("Enter");
    await expect(filters).toHaveAttribute("aria-expanded", "true");

    const priority = page.getByRole("combobox", { name: "Priority" });

    await priority.focus();
    await priority.selectOption("Urgent");
    await expect(filters).toHaveText("Filters1");
    await expect(page.getByRole("link", { name: /PLAT-4/u })).toBeHidden();

    const clear = page.getByRole("button", { name: "Clear filters" });

    await clear.focus();
    await page.keyboard.press("Enter");
    await expect(filters).toHaveText("Filters");
    await expect(clear).toBeDisabled();
    await expect(page.getByRole("link", { name: /PLAT-4/u })).toBeVisible();
  });

  test("searches from the search box", async ({ page }) => {
    await openMyIssues(page);
    await page.getByRole("searchbox", { name: "Search issues" }).fill("queue");
    await page.keyboard.press("Enter");

    await expect(page.getByRole("link", { name: /MOB-3/u })).toBeVisible();
    await expect(page.getByRole("link", { name: /PLAT-4/u })).toBeHidden();
  });
});
