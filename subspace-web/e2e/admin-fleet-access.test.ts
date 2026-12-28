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

test("a phone has room for the focus rings at the sides of the grants table", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 660 });
  await page.goto("/admin/fleet-access?as=admin&latency=0");
  await page
    .getByRole("button", { name: "Change the grant for Rui Barros" })
    .click();

  const table = page.getByRole("region", { name: "Current fleet grants" });
  const editor = page.getByRole("region", { name: "Grant for Rui Barros" });
  await expect(editor).toBeVisible();

  const outer = await table.boundingBox();
  const controls = await table.locator("select, input, button").all();

  expect(controls.length).toBeGreaterThan(5);

  // The region cuts off what passes its sides. A ring is 2 px wide, 2 px out.
  for (const control of [editor, ...controls]) {
    const box = await control.boundingBox();
    const left = (box?.x ?? Number.NaN) - (outer?.x ?? 0);
    const right = (outer?.width ?? 0) - left - (box?.width ?? 0);

    expect(Math.min(left, right)).toBeGreaterThanOrEqual(4);
  }
});
