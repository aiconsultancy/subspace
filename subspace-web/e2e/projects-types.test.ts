import { expect, test } from "@playwright/test";

import { expectNoViolations, settled } from "./helpers.ts";

for (const theme of ["dark", "light"] as const) {
  test(`manages document types by keyboard in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/projects?as=admin&latency=0");

    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });

    await button("Document types").press("Enter");
    await button("Rename Architecture").press("Enter");

    const name = page.getByRole("textbox", {
      name: "New name for Architecture",
    });

    await expect(name).toBeFocused();
    await name.press("Escape");
    await expect(button("Rename Architecture")).toBeFocused();
    await button("Add type").press("Enter");
    const input = page.getByRole("textbox", { name: "Type name" });
    await input.fill("Decision record");
    await settled(button("Create type"));
    await expectNoViolations(page);
    expect(
      await page
        .locator("html")
        .evaluate((root) => root.scrollWidth - root.clientWidth),
    ).toBeLessThanOrEqual(0);
    await input.press("Enter");
    await expect(button("Rename Decision record")).toBeVisible();
    await expect(button("Add type")).toBeFocused();
  });
}

test("saves approval rules without dropping other model rows on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/projects/PLAT/settings?as=admin&latency=0");
  const method = page.getByRole("combobox", { name: "Who must approve" });
  await expect(method).toHaveValue("any");
  await method.selectOption("all");
  const model = page.getByRole("textbox", { name: "Model 1" });
  await model.fill("New reviewer");
  const save = page.getByRole("button", { name: "Save approval settings" });
  await expect(save).toBeEnabled();
  await settled(save);
  await expectNoViolations(page);
  await save.press("Enter");
  await expect(page.getByText("Approval settings saved.")).toBeVisible();
  await expect(method).toHaveValue("all");
  await expect(model).toHaveValue("New reviewer");
  await expect(page.getByRole("textbox", { name: "Model 2" })).toHaveValue(
    "Example reviewer",
  );
  expect(
    await page
      .locator("html")
      .evaluate((root) => root.scrollWidth - root.clientWidth),
  ).toBeLessThanOrEqual(0);
});
