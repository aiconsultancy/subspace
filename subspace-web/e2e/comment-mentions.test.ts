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

test("keeps the chosen name in sight in a short window", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 320 });
  await page.goto("/issues/PLAT-2?as=admin&latency=0");
  await page.getByRole("textbox", { name: "Add a comment" }).focus();
  await page.keyboard.type("@");

  const names = page.getByRole("option");

  await expect(names).toHaveCount(8);

  for (const name of await names.all()) {
    await expect(name).toHaveAttribute("aria-selected", "true");
    await expect(name).toBeInViewport({ ratio: 0.99 });
    await page.keyboard.press("ArrowDown");
  }
});

for (const [where, path] of [
  ["an issue", "/issues/PLAT-2"],
  ["a decision", "/decisions/D-00041-PLAT"],
] as const)
  test(`moves nothing on ${where} where all of the names show`, async ({
    page,
  }) => {
    await page.goto(`${path}?as=admin&latency=0`);

    const box = page.getByRole("textbox", { name: "Add a comment" });

    const top = async () =>
      box.evaluate((text) => text.getBoundingClientRect().top);

    await box.focus();

    const before = await top();

    await page.keyboard.type("@Jo");
    await expect(page.getByRole("option")).toHaveCount(2);
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("option").last()).toBeInViewport({
      ratio: 0.99,
    });
    expect(await top()).toBe(before);
  });

test.describe("mentions by touch", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("the painted text matches the field it covers", async ({ page }) => {
    await page.goto("/issues/PLAT-2?as=admin&latency=0");
    const box = page.getByRole("textbox", { name: "Add a comment" });
    await box.fill("Thanks @Ada");
    await page
      .getByRole("option", { name: /Ada Kim/u })
      .first()
      .tap();

    await expect(box).toHaveCSS("font-size", "16px");
    await expect(page.locator(".mention-editor__paint")).toHaveCSS(
      "font-size",
      "16px",
    );
  });
});
