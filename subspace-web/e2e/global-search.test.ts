import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

const start = "/issues/mine?as=admin&latency=0";

test("searches visible records, opens an exact key and remembers it", async ({
  page,
}) => {
  await page.goto(start, { waitUntil: "domcontentloaded" });
  const trigger = page.getByRole("button", { name: "Search workspace" });

  await trigger.focus();
  await page.keyboard.press("Control+k");

  const dialog = page.getByRole("dialog", { name: "Global search" });
  const input = dialog.getByRole("combobox", { name: /Search issues/u });

  await expect(input).toBeFocused();
  await expect(
    dialog.getByRole("option", { name: "Projects", exact: true }),
  ).toBeVisible();

  await input.fill("plat-2");
  await expect(
    dialog.getByRole("group", { name: "Open", exact: true }),
  ).toContainText("Publish issue changes on the update stream");
  await expectNoViolations(page);
  await input.press("Enter");
  await expect(page).toHaveURL(/\/issues\/PLAT-2$/u);

  await trigger.click();
  await expect(dialog.getByRole("group", { name: "Recent" })).toContainText(
    "PLAT-2",
  );
  await dialog
    .getByRole("combobox", { name: "Search project" })
    .selectOption("MOB");
  await expect(dialog.getByRole("group", { name: "Recent" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await page.reload({ waitUntil: "domcontentloaded" });
  await trigger.click();
  await expect(dialog.getByRole("group", { name: "Recent" })).toHaveCount(0);
});

test("supports slash and filters without showing old results", async ({
  page,
}) => {
  await page.goto(start, { waitUntil: "domcontentloaded" });
  const trigger = page.getByRole("button", { name: "Search workspace" });

  await trigger.focus();
  await page.keyboard.press("/");

  const dialog = page.getByRole("dialog", { name: "Global search" });
  const input = dialog.getByRole("combobox", { name: /Search issues/u });

  await input.fill("Publish issue");
  await expect(dialog.getByRole("option", { name: /PLAT-2/u })).toBeVisible();
  await dialog
    .getByRole("combobox", { name: "Search project" })
    .selectOption("MOB");
  await expect(dialog.getByRole("status")).toHaveText("0 results");

  await dialog.getByRole("button", { name: "Projects", exact: true }).click();
  await input.fill("platform");
  await expect(
    dialog.getByRole("listbox").getByRole("option", { name: /Platform API/u }),
  ).toBeVisible();

  await input.fill("unmatched");
  await expect(
    dialog.getByRole("listbox").getByRole("option", { name: /Platform API/u }),
  ).toHaveCount(0);
  await expect(dialog.getByRole("status")).toHaveText("0 results");
});

test("shows current search context and opens Inbox from the keyboard", async ({
  page,
}) => {
  await page.goto(start, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Search workspace" }).click();

  const dialog = page.getByRole("dialog", { name: "Global search" });
  const input = dialog.getByRole("combobox", { name: /Search issues/u });

  await input.fill("API");
  await expect(dialog.getByRole("option", { name: /PLAT-7$/u })).toContainText(
    "Tracker · In progress",
  );
  await expect(
    dialog.getByRole("option", { name: /D-00042-PLAT$/u }),
  ).toContainText("Proposed · 2 Dec 2026");

  await input.fill("Inbox");
  await expect(
    dialog.getByRole("option", { name: "Inbox", exact: true }),
  ).toBeVisible();
  await input.press("Enter");
  await expect(page).toHaveURL(/\/inbox$/u);
});

for (const [name, viewport] of [
  ["the narrowest phone", { width: 320, height: 700 }],
  ["a phone turned sideways", { width: 667, height: 375 }],
] as const) {
  test(`fits ${name}, and shows the last row`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(start, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Search workspace" }).click();

    const dialog = page.getByRole("dialog", { name: "Global search" });
    const last = dialog.getByRole("option", { name: /^Organisation/u });

    await expect(dialog).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () =>
        dialog.evaluate((element) => element.scrollWidth - element.clientWidth),
      )
      .toBe(0);
    await page.keyboard.press("ArrowUp");
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(last).toBeInViewport({ ratio: 1 });
  });
}
