import { expect, test } from "@playwright/test";

import { expectNoViolations, expectTheme } from "./helpers.ts";

const asAdmin = "?as=admin&latency=0";

for (const theme of ["dark", "light"] as const) {
  test(`Project evidence supports the keyboard journey in ${theme}`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto(`/projects/PLAT${asAdmin}`);

    const action = page
      .getByRole("banner")
      .getByRole("link", { name: "Project evidence" });

    await expect(action).toBeVisible({ timeout: 12_000 });
    await action.focus();
    await page.keyboard.press("Enter");
    await expectTheme(page, theme);
    const menu = page.getByRole("navigation", { name: "Main menu" });

    await expect(
      menu.getByRole("link", { name: "Project evidence" }),
    ).toHaveAttribute("aria-current", "page");

    const group = page
      .locator("summary")
      .filter({ hasText: "Live updates for the web app" });

    const main = page.getByRole("main");
    const issue = main.getByRole("link", { name: /^PLAT-31 /u });

    await expect(issue).toBeVisible();
    await expectNoViolations(page);
    await group.focus();
    await page.keyboard.press("Space");
    await expect(issue).toBeHidden();
    await page.keyboard.press("Space");
    await expect(issue).toBeVisible();

    const tile = main.getByRole("button", {
      name: /^live-update-before\.png/u,
    });

    await tile.focus();
    await page.keyboard.press("Enter");
    const viewer = page.getByRole("dialog");

    await expect(
      viewer.getByRole("img", { name: "live-update-before.png" }),
    ).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(
      viewer.getByRole("img", { name: "live-update-after.png" }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("button", {
        name: /update-stream\.png|dashboard-mock-up\.png/u,
      }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(tile).toBeFocused();
    await expect(
      main.getByRole("button", { name: /^dashboard-mock-up\.png/u }),
    ).toHaveCount(0);

    await issue.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/issues\/PLAT-31$/u);
    const attachments = page.getByRole("region", { name: /^Attachments/u });

    await expect(
      attachments.getByRole("button", { name: /^dashboard-mock-up\.png/u }),
    ).toBeVisible();
    await expect(
      attachments.getByRole("button", {
        name: /^live-update-(before|after)\.png/u,
      }),
    ).toHaveCount(0);
  });
}
