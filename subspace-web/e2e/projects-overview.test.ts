import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const overview = "/projects/PLAT?as=admin&latency=0";

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`a project's overview in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("shows the status, timeline, trackers and properties", async ({
      page,
    }) => {
      await page.goto(overview);

      await expect(page).toHaveTitle("Platform API · Subspace");
      await expect(
        page.getByRole("region", { name: /^Timeline/u }).getByText("Go-live"),
      ).toBeVisible();
      await expect(
        page.getByRole("region", { name: "Trackers" }).getByRole("link"),
      ).toHaveCount(3);
      await expect(
        page
          .getByRole("complementary", { name: "Project properties" })
          .getByText("3 of 21 done"),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations with a document open", async ({ page }) => {
      // No fade-in, so colours are checked as they settle.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(overview);
      await page
        .getByRole("button", { name: /^Platform API architecture/u })
        .click();
      await expect(
        page.getByRole("dialog", { name: "Platform API architecture" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("the document viewer by keyboard", () => {
  test("opens, moves with the arrows, and closes with Escape", async ({
    page,
  }) => {
    await page.goto(overview);

    const tile = page.getByRole("button", {
      name: /^Platform API architecture/u,
    });

    await tile.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("dialog", { name: "Platform API architecture" }),
    ).toBeVisible();

    await page.keyboard.press("ArrowRight");
    await expect(
      page.getByRole("dialog", { name: "Release checklist" }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Focus goes back to the tile that opened the viewer.
    await expect(tile).toBeFocused();
  });

  test("opens the document's own page", async ({ page }) => {
    await page.goto(overview);
    await page
      .getByRole("button", { name: /^Platform API architecture/u })
      .click();
    await page.getByRole("link", { name: "Open page" }).click();

    await expect(page).toHaveTitle("Platform API architecture · Subspace");
  });
});
