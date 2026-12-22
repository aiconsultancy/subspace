import { expect, test } from "@playwright/test";

import { expectNoViolations, settled } from "./helpers.ts";

for (const theme of ["dark", "light"] as const) {
  test(`reviews an estimate mapping with the keyboard in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/projects/PLAT/settings?as=admin&latency=0");
    const scale = page.getByRole("combobox", { name: "Estimate scale" });
    await scale.selectOption("exponential");
    await scale.focus();
    await expect(page.getByText(/3 → 4 \(1 issue\)/u)).toBeVisible();
    const change = page.getByRole("button", { name: "Change scale" });
    await expect(change).toBeEnabled();
    await settled(change);
    await expectNoViolations(page);

    const overflow = await page
      .locator("html")
      .evaluate((root) => root.scrollWidth - root.clientWidth);

    expect(overflow).toBeLessThanOrEqual(0);
    await page.keyboard.press("Tab");
    await expect(change).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("alertdialog")).toContainText("3 → 4");
    await page.keyboard.press("Escape");
    await expect(change).toBeFocused();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Apply scale" }).press("Enter");
    await expect(page.getByText(/Issues remapped: 1/u)).toBeVisible();
    await expect(change).toBeDisabled();
  });
}
