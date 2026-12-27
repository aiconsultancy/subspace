import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

for (const theme of ["dark", "light"] as const) {
  test(`Fleet access on a narrow screen in the ${theme} theme`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 480, height: 900 });
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto("/admin/fleet-access?as=admin&latency=0");
    await expect(
      page.getByRole("heading", { name: "Fleet grants" }),
    ).toBeVisible();

    const change = page.getByRole("button", {
      name: "Change the grant for Rui Barros",
    });

    await change.focus();
    await change.press("Enter");
    const row = page.getByRole("region", { name: "Grant for Rui Barros" });
    await expect(row).toBeFocused();
    const pairing = row.getByRole("checkbox", { name: "Allow pairing" });
    await expect(pairing).toBeChecked();
    await expectNoViolations(page);

    // Saving disables the button, which only a browser takes focus from.
    await pairing.press("Space");
    await row.getByRole("button", { name: "Save grant" }).press("Enter");
    await expect(row.getByText("Grant saved.")).toBeVisible();
    await expect(row).toBeFocused();
  });
}
