import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";
const title = "Stream issue changes to the web app over server-sent events";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

async function openIssue(page: Page, key = "PLAT-31", query = asAdmin) {
  await page.goto(`/issues/${key}${query}`);
  await expect(
    page.getByRole("heading", { level: 1, name: key }),
  ).toBeVisible();
  await expect(page.getByText("Comments").first()).toBeVisible();
}

function properties(page: Page) {
  return page.getByRole("complementary", { name: "Properties" });
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`the issue page in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openIssue(page);
      await expect(page.getByRole("heading", { name: title })).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations for a tracker and for a viewer", async ({
      page,
    }) => {
      await openIssue(page, "PLAT-1");
      await expectNoViolations(page);

      await openIssue(page, "PLAT-31", "?as=viewer&latency=0");
      await expect(page.getByText("You can view Platform API.")).toBeVisible();
      await expectNoViolations(page);
    });

    test("has no violations while a property and the drawer are open", async ({
      page,
    }) => {
      await openIssue(page);
      await properties(page)
        .getByRole("button", { name: "Edit labels" })
        .click();
      await expect(
        properties(page).getByRole("button", { name: "Save labels" }),
      ).toBeVisible();
      await expectNoViolations(page);

      await properties(page)
        .getByRole("button", { name: "Discard labels change" })
        .click();
      await page
        .getByRole("button", { name: "Edit", exact: true })
        .first()
        .click();
      await expect(
        page.getByRole("dialog", { name: "Edit issue" }),
      ).toBeVisible();
      await expectNoViolations(page);
    });

    test("has no violations when the issue isn't available", async ({
      page,
    }) => {
      await page.goto(`/issues/PLAT-999${asAdmin}`);
      await expect(
        page.getByRole("heading", { name: "Issue not found" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("the issue page by keyboard", () => {
  test("edits a property with F2, saves with Enter, discards with Escape", async ({
    page,
  }) => {
    await openIssue(page);

    const pencil = properties(page).getByRole("button", {
      name: "Edit priority",
    });

    await pencil.focus();
    await page.keyboard.press("F2");

    const select = properties(page).getByRole("combobox", { name: "Priority" });

    await expect(select).toBeFocused();
    await select.selectOption("Low");
    await page.keyboard.press("Enter");
    await expect(pencil).toBeFocused();
    await expect(properties(page)).toContainText("Low");

    await page.keyboard.press("F2");
    await expect(select).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(pencil).toBeFocused();
  });

  test("opens the Edit drawer on the title and closes it with Escape", async ({
    page,
  }) => {
    await openIssue(page);

    const edit = page
      .getByRole("button", { name: "Edit", exact: true })
      .first();

    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Title" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Edit issue" })).toBeHidden();
    await expect(edit).toBeFocused();
  });

  test("ticks a to-do and posts a comment", async ({ page }) => {
    await openIssue(page);

    const todo = page.getByRole("checkbox", { name: "Write the runbook" });

    await todo.focus();
    await page.keyboard.press("Space");
    await expect(todo).toBeChecked();

    await page.getByRole("textbox", { name: "Add a comment" }).fill("On it.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(page.getByText("On it.", { exact: true })).toBeVisible();
  });
});
