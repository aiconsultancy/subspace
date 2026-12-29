import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

test("edits a table in formatted mode on a narrow screen without rewriting untouched source", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 820 });
  await page.goto(
    "/projects/PLAT/documents/00000000-0000-4000-8000-000000000901?as=admin&latency=0",
  );
  await page.getByRole("button", { name: "Edit document" }).click();
  const markdown = page.getByRole("textbox", { name: "Markdown content" });
  const source = await markdown.inputValue();
  const formatted = page.getByText("Formatted", { exact: true });
  await formatted.click();
  const editor = page.getByRole("textbox", { name: "Formatted content" });
  await expect(editor.getByRole("table")).toBeVisible();
  await expectNoViolations(page);
  expect(
    await page.locator("html").evaluate((root) => root.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await page.getByText("Markdown", { exact: true }).click();
  await expect(markdown).toHaveValue(source);

  await formatted.click();
  await editor.getByRole("cell", { name: "Sessions", exact: true }).click();
  await page.keyboard.press("Home");
  await page.getByRole("button", { name: "Bold", exact: true }).click();
  await page.keyboard.type("Active");
  await page.keyboard.type(" ");
  await page.getByText("Markdown", { exact: true }).click();
  await expect(markdown).toHaveValue(/\*\*Active\*\* Sessions/u);
  await expect(
    page.getByText("Saved privately", { exact: true }),
  ).toBeVisible();
});

test.describe("formatted mode by touch", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("headings stay larger than the text", async ({ page }) => {
    await page.goto(
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000901?as=admin&latency=0",
    );
    await page.getByRole("button", { name: "Edit document" }).click();
    await page.getByText("Formatted", { exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Formatted content" });

    await expect(editor).toHaveCSS("font-size", "16px");
    await expect(editor.getByRole("heading", { level: 2 }).first()).toHaveCSS(
      "font-size",
      "18px",
    );
  });
});
