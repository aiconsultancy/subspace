import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const billing = "How billing fits together";
const launch = "Launch guide for teams that move to the new platform";
const mobile = "Mobile release plan";

/** The menu's favourites, which show on every page. */
const favourites = (page: Page) =>
  page.getByRole("list", { name: "Favourites" });

/** Drags over the upper half of a target. The page hears of it from the second move there. */
async function dragOver(target: Locator) {
  for (const x of [40, 42]) await target.hover({ position: { x, y: 3 } });
}

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page
    .locator("html")
    .evaluate((root) => root.scrollWidth - root.clientWidth);

  expect(overflow).toBe(0);
}

test("creates a document from a template and keeps it as a favourite", async ({
  page,
}) => {
  await page.goto("/documents?project=WEB&as=admin&latency=0");
  await page.getByRole("button", { name: "New document" }).click();

  const create = page.getByRole("dialog", { name: "New document" });

  await create.getByText("Answer for the support guide").click();
  await expect(
    create.getByRole("radio", { name: "Answer for the support guide" }),
  ).toBeChecked();
  await create.getByLabel("Title").fill("Late fees");
  await create.getByRole("button", { name: "Create document" }).click();

  // The copy opens in the editor, with the template's text.
  await expect(
    page.getByRole("textbox", { name: "Markdown content" }),
  ).toContainText("# What the customer asks");
  await page.getByRole("button", { name: "Close editor" }).click();
  await page.getByRole("button", { name: "Favourite Late fees" }).click();
  await expect(favourites(page).getByRole("link")).toHaveText([
    billing,
    launch,
    mobile,
    "Late fees",
  ]);
  await expectNoViolations(page);
});

test("reorders the favourites by dragging and from the keyboard", async ({
  page,
}) => {
  await page.goto("/issues/mine?as=admin&latency=0");

  const links = favourites(page).getByRole("link");

  await links.filter({ hasText: mobile }).dragTo(
    links.filter({ hasText: billing }),
    // The upper half of a row puts it above.
    { targetPosition: { x: 40, y: 3 } },
  );
  await expect(links).toHaveText([mobile, billing, launch]);

  const reorder = page.getByRole("button", { name: `Reorder ${mobile}` });

  await reorder.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Move down" }).press("Enter");
  await expect(links).toHaveText([billing, mobile, launch]);
  await expect(reorder).toBeFocused();
});

test("shows where a dragged favourite goes only over the section", async ({
  page,
}) => {
  await page.goto("/issues/mine?as=admin&latency=0");

  const rows = favourites(page).getByRole("listitem");
  const line = favourites(page).locator("li > div > span");

  await rows.filter({ hasText: mobile }).hover();
  await page.mouse.down();
  await dragOver(rows.filter({ hasText: launch }));
  await dragOver(rows.filter({ hasText: billing }));
  await expect(line).toHaveCount(1);
  await dragOver(page.getByRole("main"));
  await expect(line).toHaveCount(0);
  await page.mouse.up();
  await expect(rows).toHaveText([billing, launch, mobile]);
});

test("fits a narrow phone, with the favourites behind the menu button", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/documents?project=WEB&as=admin&latency=0");
  await page.getByRole("button", { name: "New document" }).click();
  await expect(page.getByRole("radio", { name: "Release plan" })).toBeVisible();
  await expectNoSidewaysScroll(page);
  await page.keyboard.press("Escape");
  await expect(favourites(page)).toBeHidden();
  await page.getByRole("button", { name: "Open menu" }).click();
  await expectNoViolations(page);
  await expectNoSidewaysScroll(page);

  // Escape closes an open menu first, and then the drawer.
  await page.getByRole("button", { name: `Reorder ${launch}` }).click();
  await expect(page.getByRole("menuitem", { name: "Move up" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(favourites(page)).toBeVisible();
  await favourites(page).getByRole("link", { name: billing }).click();
  await expect(favourites(page)).toBeHidden();
  await expect(
    page.getByRole("button", { name: `Favourite ${billing}` }),
  ).toHaveAttribute("aria-pressed", "true");
  await expectNoSidewaysScroll(page);
});

for (const path of [
  "/projects/WEB/settings?as=admin&latency=0",
  "/admin/document-types?as=admin&latency=0",
])
  test(`edits a template on a narrow phone at ${path}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(path);

    const section = page.getByRole("region", { name: "Document templates" });

    await section
      .getByRole("button", { name: /^Edit / })
      .first()
      .click();
    await expect(page.getByRole("dialog").getByLabel("Title")).toBeVisible();
    await expectNoSidewaysScroll(page);
    await expectNoViolations(page);
  });
