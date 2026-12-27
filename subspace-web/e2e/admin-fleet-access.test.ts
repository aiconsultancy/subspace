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

test("Close comes after the editor on a phone, on the screen as for the keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 660 });
  await page.goto("/admin/fleet-access?as=admin&latency=0");
  await page
    .getByRole("button", { name: "Change the grant for Rui Barros" })
    .click();

  const remove = page.getByRole("button", {
    name: "Remove the grant for Rui Barros",
  });

  const close = page.getByRole("button", {
    name: "Close the editor for Rui Barros",
  });

  await remove.focus();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();

  const above = await remove.boundingBox();
  const below = await close.boundingBox();

  expect(below?.y).toBeGreaterThanOrEqual(
    (above?.y ?? Number.NaN) + (above?.height ?? 0),
  );
});
