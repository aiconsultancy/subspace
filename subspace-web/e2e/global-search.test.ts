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

test("finds a document by its text and opens it", async ({ page }) => {
  await page.goto(start, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Search workspace" }).click();

  const dialog = page.getByRole("dialog", { name: "Global search" });

  await dialog
    .getByRole("combobox", { name: /Search issues/u })
    .fill("support rota");
  await expect(
    dialog.getByRole("group", { name: "Documents", exact: true }),
  ).toContainText("Release checklist");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/projects\/PLAT\/documents\//u);
  await expect(page).toHaveTitle("Release checklist · Subspace");
});

test("creates an issue from any page by keyboard", async ({ page }) => {
  await page.goto("/decisions?project=MOB&as=admin&latency=0");

  const trigger = page.getByRole("button", { name: "Search workspace" });
  const drawer = page.getByRole("dialog", { name: "New issue" });
  const title = drawer.getByRole("textbox", { name: "Title" });

  const openDrawer = async () => {
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: /Search issues/u }).fill("new");
    await page.keyboard.press("Enter");
    await expect(title).toBeFocused();
  };

  await trigger.focus();

  // The first opening loads the drawer. The second finds it there.
  for (const opening of [1, 2]) {
    await test.step(`cancels opening ${opening}`, async () => {
      await openDrawer();
      await expect(page).toHaveURL(/\/decisions\?project=MOB/u);
      await expectNoViolations(page);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      await expect(trigger).toBeFocused();
    });
  }

  await openDrawer();
  await page.keyboard.type("Check the release notes");
  await drawer
    .getByRole("textbox", { name: "Summary" })
    .fill("Read them once more before the release.");
  await drawer.getByRole("button", { name: "Create issue" }).press("Enter");
  await expect(page).toHaveURL(/\/issues\/MOB-\d+$/u);
  await expect(drawer).toBeHidden();
});

test("gives access from any page", async ({ page }) => {
  const trigger = page.getByRole("button", { name: "Search workspace" });
  const drawer = page.getByRole("dialog", { name: "Give access" });

  const openDrawer = async () => {
    await trigger.focus();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: /Search issues/u }).fill("give");
    await page.keyboard.press("Enter");
    await expect(drawer).toBeVisible();
    await expect(page).toHaveURL(/\/admin\/people$/u);
  };

  await page.goto(start, { waitUntil: "domcontentloaded" });

  // The first opening leaves My issues, and the shell moves focus to a new
  // page. The second starts on People, where focus was on Search.
  for (const [from, place] of [
    ["My issues", page.getByRole("main")],
    ["People", trigger],
  ] as const) {
    await test.step(`closes the drawer opened from ${from}`, async () => {
      await openDrawer();
      await expectNoViolations(page);
      await page.keyboard.press("Escape");
      await expect(drawer).toBeHidden();
      await expect(place).toBeFocused();
    });
  }

  await openDrawer();
  await drawer.getByRole("combobox", { name: "Person" }).selectOption({
    label: "Mei Lin (mei.lin@example.test)",
  });
  await drawer
    .getByRole("combobox", { name: "Initiative" })
    .selectOption({ label: "Research" });
  await drawer.getByRole("button", { name: "Give access" }).click();
  await expect(
    page.getByText("Mei Lin can now contribute to Research."),
  ).toBeVisible();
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
    const last = dialog.getByRole("option", { name: /^Give access/u });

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
