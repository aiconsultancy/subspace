import { expect, test } from "@playwright/test";

import { expectBelowTopBar, expectNoViolations } from "./helpers.ts";

const asAdmin = "?as=admin&latency=0";

for (const theme of ["dark", "light"] as const) {
  test.describe(`the projects list in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("lists the projects with their progress", async ({ page }) => {
      await page.goto(`/projects${asAdmin}`);

      await expect(page).toHaveTitle("Projects · Subspace");
      await expect(
        page.getByRole("progressbar", { name: "Platform API issues done" }),
      ).toHaveAttribute("aria-valuetext", "3 of 21 done");
      await expect(
        page.getByRole("link", { name: "Mobile app" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("the projects list by keyboard", () => {
  test("scrolls the table and opens a project", async ({ page }) => {
    await page.goto(`/projects${asAdmin}`);

    const table = page.getByRole("region", { name: "Projects" });

    await expect(
      table.getByRole("link", { name: "Platform API" }),
    ).toBeVisible();
    await table.focus();
    await expect(table).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(
      table.getByRole("link", { name: "Platform API" }),
    ).toBeFocused();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/\/projects\/PLAT$/u);
    await expect(page).toHaveTitle("Platform API · Subspace");
  });
});

test("the document types come into view from further down the page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 260 });
  await page.goto("/projects?as=viewer&latency=0");

  const button = page.getByRole("button", { name: "Document types" });
  const types = page.getByRole("heading", { name: "Document types" });
  const html = page.locator("html");

  const scrollDown = async () => {
    await page.mouse.move(200, 200);
    await page.mouse.wheel(0, 2000);
    await expect
      .poll(async () => html.evaluate((root) => root.scrollTop))
      .toBeGreaterThan(200);
  };

  await expect(
    page.getByRole("link", { name: "Customer portal" }),
  ).toBeVisible();
  await scrollDown();
  await button.press("Enter");
  await expectBelowTopBar(types);
  await button.press("Enter");
  await expect(types).toBeHidden();

  // A link that a person follows while the page is open.
  await scrollDown();
  await html.evaluate((root) => {
    root.ownerDocument.location.hash = "document-types";
  });
  await expectBelowTopBar(types);
});
