import { expect, test } from "@playwright/test";

test("inserts and undoes a mention while keeping its posted name", async ({
  page,
}) => {
  await page.goto("/issues/PLAT-2?as=admin&latency=0", {
    waitUntil: "domcontentloaded",
  });
  const box = page.getByRole("textbox", { name: "Add a comment" });

  await box.fill("Thanks @Ada");
  await expect(
    page.getByRole("listbox", { name: "People to mention" }),
  ).toContainText("Ada Kim");
  await box.press("Enter");
  await expect(box).toHaveValue("Thanks @Ada Kim ");
  await expect(box).toHaveCSS("color", "rgba(0, 0, 0, 0)");
  await expect(page.locator(".mention-editor__name")).toHaveText("@Ada Kim");
  await box.press("Control+z");
  await expect(box).toHaveValue("Thanks @Ada");
  await box.press("Control+Shift+z");
  await expect(box).toHaveValue("Thanks @Ada Kim ");
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await expect(
    page.locator(".markdown .mention").filter({ hasText: "@Ada Kim" }),
  ).toBeVisible();
});
