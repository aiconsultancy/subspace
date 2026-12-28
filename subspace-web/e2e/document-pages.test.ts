import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Page } from "@playwright/test";

const guide = "Billing questions: a guide for support";
const portal = "/documents?project=WEB&as=admin&latency=0";

const documents = (page: Page) =>
  page.getByRole("list", { name: "Documents", exact: true });

/** Opens a page's menu and picks an item, from the keyboard. */
async function pick(page: Page, title: string, item: string) {
  await page.getByRole("button", { name: `Actions for ${title}` }).focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: item }).press("Enter");
}

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page
    .locator("html")
    .evaluate((root) => root.scrollWidth - root.clientWidth);

  expect(overflow).toBe(0);
}

test("creates a page, nests, moves, archives and unarchives it from the keyboard", async ({
  page,
}) => {
  await page.goto(portal);
  await page.getByRole("button", { name: "New document" }).press("Enter");

  const create = page.getByRole("dialog", { name: "New document" });

  await expect(create.getByLabel("Title")).toBeFocused();
  await page.keyboard.type("Late fees");
  await page.keyboard.press("Enter");

  // The new document opens in the editor, with its text ready to write.
  await expect(
    page.getByRole("textbox", { name: "Markdown content" }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Close editor" }).press("Enter");
  await page.getByRole("button", { name: "New child page" }).press("Enter");
  await expect(
    page.getByRole("dialog", { name: "New child page" }).getByLabel("Title"),
  ).toBeFocused();
  await page.keyboard.type("Who can waive one");
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("textbox", { name: "Markdown content" }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Close editor" }).press("Enter");
  await expect(
    page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link"),
  ).toHaveText(["WEB · Customer portal", "Late fees"]);
  await page.getByRole("link", { name: "Back to Documents" }).press("Enter");

  // The tree shows the new page open, with its child page under it.
  await expect(
    page.getByRole("list", { name: "Child pages of Late fees" }),
  ).toHaveText(/Who can waive one/u);

  await pick(page, "Late fees", "Move under…");

  const move = page.getByRole("dialog", { name: "Move “Late fees”" });

  await move
    .getByLabel("Put it under")
    .selectOption({ label: "How billing fits together" });
  await expect(
    move.getByText("The page below it moves with it."),
  ).toBeVisible();
  await move.getByRole("button", { name: "Move page" }).press("Enter");
  await expect(
    page.getByRole("list", {
      name: "Child pages of How billing fits together",
    }),
  ).toHaveText(/Late fees.*Who can waive one/u);

  await pick(page, "Late fees", "Archive…");

  const archive = page.getByRole("alertdialog", {
    name: "Archive “Late fees”?",
  });

  await expect(
    archive.getByRole("radio", { name: "Move it up a level" }),
  ).toBeChecked();
  await archive.getByRole("button", { name: "Archive page" }).press("Enter");
  await expect(archive).toBeHidden();
  await expect(
    page.getByRole("list", {
      name: "Child pages of How billing fits together",
    }),
  ).toHaveText(/^Who can waive one/u);
  await expect(
    page.getByRole("list", { name: "Other documents" }),
  ).toContainText("Late fees");
  await expect(documents(page)).not.toContainText("Late fees");

  await pick(page, "How billing fits together", "Archive…");
  await page.getByRole("radio", { name: "Archive it too" }).press("Space");
  await page.getByRole("button", { name: "Archive page" }).press("Enter");

  const others = page.getByRole("region", { name: "Other documents" });

  await expect(others.getByRole("listitem")).toHaveCount(3);
  await others
    .getByRole("button", { name: "Unarchive Who can waive one" })
    .press("Enter");

  // The page above it is still archived, so it goes to the end of the tree.
  await expect(
    page.getByText("went to the end of the top level"),
  ).toBeVisible();
  await expect(documents(page).getByRole("link").last()).toHaveText(
    "Who can waive one",
  );
  await expect(others.locator("a:focus")).toHaveCount(1);
  await others
    .getByRole("button", { name: "Unarchive How billing fits together" })
    .press("Enter");
  await expect(page.getByText("It is back at the top level.")).toBeVisible();
  await expect(documents(page)).toContainText("How billing fits together");
  await expect(others.getByRole("listitem")).toHaveCount(1);
});

for (const { theme, width } of [
  { theme: "dark", width: 1280 },
  { theme: "light", width: 320 },
] as const) {
  test(`shows five levels at ${String(width)} pixels in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.setViewportSize({ width, height: 800 });
    await page.goto(portal);

    for (const title of [
      guide,
      "Part-month charges",
      "How the sum is worked out",
      "What the invoice says when a customer changes plan twice in the same month",
    ])
      await page
        .getByRole("button", { name: `Child pages of ${title}` })
        .click();

    await expect(
      page.getByRole("link", { name: "The same words in Portuguese" }),
    ).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectNoViolations(page);
    await page
      .getByRole("button", { name: "Actions for The same words in Portuguese" })
      .click();
    await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
    await expectNoSidewaysScroll(page);
    await page.keyboard.press("Escape");

    await page
      .getByRole("link", { name: "The same words in Portuguese" })
      .click();
    await expect(
      page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("link"),
    ).toHaveCount(5);
    await expectNoSidewaysScroll(page);
    await expectNoViolations(page);
  });
}
