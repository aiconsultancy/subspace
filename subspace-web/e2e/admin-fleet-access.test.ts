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
    const recipient = page.getByRole("combobox", { name: "Grant recipient" });
    await recipient.selectOption({ label: "Rui Barros" });
    await expect(
      page.getByRole("checkbox", { name: "Allow pairing" }),
    ).toBeChecked();
    await expectNoViolations(page);
  });
}
