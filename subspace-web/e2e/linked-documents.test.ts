import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Page } from "@playwright/test";

async function expectNoSidewaysScroll(page: Page) {
  const overflow = await page
    .locator("html")
    .evaluate((root) => root.scrollWidth - root.clientWidth);

  expect(overflow).toBe(0);
}

test("links documents found by their text to an issue, and unlinks one", async ({
  page,
}) => {
  await page.goto("/issues/PLAT-10?as=contributor&latency=0");

  const documents = page.getByRole("list", { name: "Linked documents" });
  const open = page.getByRole("button", { name: "Link documents" });

  await open.click();

  const picker = page.getByRole("dialog", {
    name: "Link documents to PLAT-10",
  });

  const search = picker.getByRole("searchbox", { name: "Search documents" });

  await expect(search).toBeFocused();
  await search.fill("support rota");
  await expect(picker.getByRole("checkbox")).toHaveCount(1);
  await expect(picker.getByText("support rota", { exact: true })).toBeVisible();
  await picker.getByRole("checkbox", { name: /^Release checklist/u }).check();
  await search.fill("");
  await picker
    .getByRole("checkbox", { name: /^Platform API architecture/u })
    .check();
  await expectNoViolations(page);
  await picker.getByRole("button", { name: "Link 2 documents" }).click();

  await expect(picker).toBeHidden();
  await expect(open).toBeFocused();
  await expect(documents.getByRole("link")).toHaveText([
    "Platform API architecture",
    "Release checklist",
  ]);

  await page
    .getByRole("button", { name: "Unlink Platform API architecture" })
    .click();
  await expect(documents.getByRole("link")).toHaveText(["Release checklist"]);

  await documents.getByRole("link", { name: "Release checklist" }).click();
  await page.getByRole("button", { name: "Details" }).click();
  await expect(
    page
      .getByRole("list", { name: "Issues" })
      .getByRole("link", { name: /PLAT-10/u }),
  ).toBeVisible();
});

test("fits the documents of an issue on the narrowest phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/issues/PLAT-12?as=contributor&latency=0");

  const guide = page.getByRole("link", { name: /^Launch guide/u });

  await expect(guide).toBeVisible();
  await expectNoSidewaysScroll(page);

  await page.getByRole("button", { name: "Link documents" }).click();
  const picker = page.getByRole("dialog");

  await expect(picker.getByRole("checkbox").first()).toBeVisible();
  // The dialog is the whole screen, with its buttons in reach.
  await expect(picker).toHaveCSS("width", "320px");
  await expect(picker).toHaveCSS("height", "640px");
  await expect(
    picker.getByRole("button", { name: "Link documents" }),
  ).toBeInViewport({ ratio: 1 });
  await picker.getByRole("button", { name: "Close" }).click();

  await guide.click();
  await page.getByRole("button", { name: "Details" }).click();
  await expect(page.getByRole("heading", { name: "Used in" })).toBeVisible();
  await expectNoSidewaysScroll(page);
});
