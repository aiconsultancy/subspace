import { expect, test } from "@playwright/test";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

test.use({
  viewport: { width: 393, height: 660 },
  hasTouch: true,
  isMobile: true,
});

/** Opens a page in the shell; the first load can be slow. */
async function open(page: Page, path: string) {
  await page.goto(`${path}${path.includes("?") ? "&" : "?"}${asAdmin}`);
  await expect(page.getByRole("banner")).toBeVisible({ timeout: 15_000 });
}

async function boxOf(control: Locator) {
  await expect(control).toBeVisible();
  const box = await control.boundingBox();

  if (box === null) throw new Error("The control is not on the screen.");

  return box;
}

async function sideways(page: Page) {
  const width = page.viewportSize()?.width ?? 0;

  return page
    .locator("html")
    .evaluate((root, wide) => root.scrollWidth - wide, width);
}

test.describe("a phone", () => {
  test("shows one row for an issue's notifications, and marks them all read", async ({
    page,
  }) => {
    await open(page, "/inbox");

    const rows = page
      .getByRole("list", { name: "Notifications" })
      .getByRole("listitem");

    const more = page.getByRole("button", {
      name: "1 earlier: You were mentioned in D-00023-WEB",
    });

    await expect(more).toHaveAttribute("aria-expanded", "false");
    const folded = await rows.count();

    await more.tap();
    await expect(rows).toHaveCount(folded + 1);

    await page
      .getByRole("button", {
        name: "Mark 2 read: You were mentioned in D-00023-WEB",
      })
      .tap();
    await expect(rows).toHaveCount(folded - 1);
  });

  test("keeps the selection and the focus when a group is marked read", async ({
    page,
  }) => {
    await open(page, "/inbox?view=all");

    const other = page.getByRole("checkbox", {
      name: "Select WEB-4 moved to In review",
    });

    await other.check();
    await page
      .getByRole("button", {
        name: "Mark 2 read: You were mentioned in D-00023-WEB",
      })
      .press("Enter");
    await expect(
      page.getByRole("button", {
        name: "1 earlier: You were mentioned in D-00023-WEB",
      }),
    ).toBeFocused();
    await expect(other).toBeChecked();
  });

  for (const [name, path, action, text] of [
    ["an issue's", "/issues/PLAT-31", "Edit priority", "Pages poll today"],
    [
      "a decision's",
      "/decisions/D-00025-WEB",
      "Withdraw proposal",
      "Show one optional question",
    ],
  ] as const)
    test(`folds ${name} properties to one line above the text`, async ({
      page,
    }) => {
      await open(page, path);

      const fold = page.getByRole("button", { name: /^Properties/u });
      const control = page.getByRole("button", { name: action });

      const words = page.getByRole("main").getByText(text).first();

      expect((await boxOf(fold)).y).toBeLessThan((await boxOf(words)).y);
      await expect(control).toBeHidden();

      await fold.tap();
      await expect(control).toBeVisible();
      await expect(fold).toHaveAttribute("aria-expanded", "true");
    });

  test("saves the due date on blur and keeps its open editor when the tablet turns", async ({
    page,
  }) => {
    await open(page, "/issues/PLAT-31");
    const fold = page.getByRole("button", { name: /^Properties/u });

    await fold.tap();
    await page.getByRole("button", { name: "Edit due date" }).tap();
    const field = page.getByLabel("Due date", { exact: true });

    await field.fill("2027-01-15");
    await fold.tap();
    await page.setViewportSize({ width: 1180, height: 820 });

    await expect(fold).toHaveCount(0);
    // Folding blurs the date control, which commits the edit.
    await page.getByRole("button", { name: "Edit due date" }).tap();
    await expect(field).toHaveValue("2027-01-15");

    await field.fill("2027-01-16");
    await page.setViewportSize({ width: 820, height: 1180 });
    await expect(fold).toHaveAttribute("aria-expanded", "true");
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("2027-01-16");
  });

  test("keeps a pending type change while properties are folded", async ({
    page,
  }) => {
    await open(page, "/issues/PLAT-9");
    const fold = page.getByRole("button", { name: /^Properties/u });
    await fold.tap();
    await page.getByRole("button", { name: "Edit type" }).tap();
    const type = page.getByRole("combobox", { name: "Type" });

    await type.selectOption({ label: "Tracker" });
    await expect(page.getByText("Saving removes the estimate.")).toBeVisible();
    await fold.tap();
    await expect(type).toBeHidden();
    await fold.tap();
    await expect(type).toHaveValue("tracker");
    await expect(page.getByRole("button", { name: "Save type" })).toBeEnabled();
  });

  test("swipes between the board's columns, and the page stays put", async ({
    page,
  }) => {
    await open(page, "/issues?project=PLAT&layout=board");

    const triage = page.getByRole("region", { name: "Triage" });
    const backlog = page.getByRole("region", { name: "Backlog" });
    const first = await boxOf(triage);
    const second = await boxOf(backlog);

    expect(second.y).toBe(first.y);
    expect(second.x).toBeLessThan(393);
    expect(await sideways(page)).toBe(0);

    await backlog.evaluate((column) => {
      column.scrollIntoView({ inline: "start", block: "nearest" });
    });
    await expect
      .poll(async () => (await boxOf(backlog)).x)
      .toBeLessThan(second.x);
  });

  test("gives a drawer the whole screen, with its buttons side by side", async ({
    page,
  }) => {
    await open(page, "/issues/mine");
    await page.getByRole("button", { name: "New issue" }).tap();

    const drawer = page.getByRole("dialog", { name: "New issue" });
    const cancel = drawer.getByRole("button", { name: "Cancel" });
    const create = drawer.getByRole("button", { name: "Create issue" });

    await expect.poll(async () => (await boxOf(drawer)).x).toBe(0);
    expect((await boxOf(drawer)).width).toBe(393);
    expect((await boxOf(cancel)).y).toBe((await boxOf(create)).y);
    expect((await boxOf(create)).height).toBeGreaterThanOrEqual(44);
  });

  for (const path of [
    "/issues/mine",
    "/issues?project=PLAT&layout=board",
    "/projects/PLAT",
  ])
    test(`does not scroll ${path} sideways with text twice the size`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 360, height: 660 });
      await open(page, path);
      await expect(page.getByRole("main").getByRole("link")).not.toHaveCount(0);
      await page.addStyleTag({
        content: "html { text-size-adjust: 200% !important; }",
      });

      await expect.poll(async () => sideways(page)).toBe(0);
    });
});
