import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";

async function openProject(page: Page, query = "") {
  await page.goto(`/issues${asAdmin}&project=PLAT${query}`);
  await expect(page.getByText("Live updates for the web app")).toBeVisible();
}

function column(page: Page, name: string) {
  return page.getByRole("region", { name, exact: true });
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`the issue board in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openProject(page, "&layout=board&view=all");
      await page.getByRole("button", { name: "Show closed columns" }).click();
      await expect(column(page, "Cancelled")).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("list or board", () => {
  test("stays on the board after a reload", async ({ page }) => {
    await openProject(page);
    await page.getByRole("button", { name: "Board" }).click();
    await expect(column(page, "Backlog")).toBeVisible();

    await page.reload();

    await expect(column(page, "Backlog")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Board", pressed: true }),
    ).toBeVisible();
  });

  test("a link with the list does not change the saved choice", async ({
    page,
  }) => {
    await openProject(page);
    await page.getByRole("button", { name: "Board" }).click();
    await expect(column(page, "Backlog")).toBeVisible();

    await openProject(page, "&layout=list");
    await expect(
      page.getByRole("button", { name: "List", pressed: true }),
    ).toBeVisible();
    await expect(column(page, "Backlog")).toBeHidden();

    await openProject(page);
    await expect(column(page, "Backlog")).toBeVisible();
  });
});

test.describe("the issue board", () => {
  test("combines multi-person filters, shows parent context and reloads the same board", async ({
    page,
  }) => {
    await openProject(page, "&layout=board");
    await page.getByRole("button", { name: /^Filters/u }).click();

    const assignee = page.getByRole("button", { name: /^Assignee/u });
    await assignee.focus();
    await page.keyboard.press("Enter");
    const rui = page.getByRole("menuitemcheckbox", { name: "Rui Barros" });
    await rui.focus();
    await page.keyboard.press("Space");
    await expect(rui).toHaveAttribute("aria-checked", "true");

    const agent = page.getByRole("menuitemcheckbox", {
      name: "Perseus (agent)",
    });

    await agent.focus();
    await page.keyboard.press("Space");
    await expect(agent).toHaveAttribute("aria-checked", "true");
    await expectNoViolations(page);
    await page.keyboard.press("Escape");
    await expect(assignee).toBeFocused();

    const owner = page.getByRole("button", { name: /^Owner/u });
    await owner.click();
    await page.getByRole("menuitemcheckbox", { name: "No owner" }).click();
    await page.getByRole("menuitemcheckbox", { name: "Rui Barros" }).click();
    await page.keyboard.press("Escape");

    const card = (key: string) =>
      page.getByRole("link", { name: new RegExp(`^${key}:`, "u") });

    await expect(card("PLAT-10")).toBeVisible();
    await expect(
      page
        .getByRole("listitem")
        .filter({ has: card("PLAT-9") })
        .getByTitle("Sub-issue of PLAT-7: Issue tracker API, version 1"),
    ).toBeVisible();
    await expect(card("PLAT-8")).toBeHidden();
    await expect(card("PLAT-24")).toBeHidden();
    await expect(card("PLAT-14")).toBeHidden();

    const shared = new URL(page.url());
    expect(
      JSON.parse(shared.searchParams.get("assignee") ?? "null"),
    ).toHaveLength(2);
    expect(JSON.parse(shared.searchParams.get("owner") ?? "null")).toHaveLength(
      2,
    );
    await page.reload();
    await expect(card("PLAT-9")).toBeVisible();
    await expect(card("PLAT-10")).toBeVisible();
    await expect(card("PLAT-24")).toBeHidden();
    await page.getByRole("button", { name: /^Filters/u }).click();
    await expect(assignee).toHaveAccessibleName("Assignee 2 selected");
    await expect(owner).toHaveAccessibleName("Owner 2 selected");
  });

  test("moves a card from the keyboard menu", async ({ page }) => {
    await openProject(page, "&layout=board");

    const menu = page.getByRole("button", { name: "Move PLAT-21 to…" });

    await menu.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.getByRole("menuitem", { name: "In progress" }).focus();
    await page.keyboard.press("Enter");

    await expect(
      column(page, "In progress").getByRole("link", { name: /^PLAT-21:/u }),
    ).toBeVisible();
    await expect(
      column(page, "Backlog").getByRole("link", { name: /^PLAT-21:/u }),
    ).toBeHidden();

    await column(page, "In progress")
      .getByRole("link", { name: /^PLAT-21:/u })
      .click();
    await expect(
      page
        .getByRole("list", { name: "State" })
        .locator('[aria-current="step"]'),
    ).toContainText("In progress");
  });

  test("shows a card's preview when the pointer rests on it", async ({
    page,
  }) => {
    await openProject(page, "&layout=board");
    await page.getByRole("link", { name: /^PLAT-21:/u }).hover();

    const preview = page.getByRole("tooltip");

    await expect(preview).toBeVisible();
    await expect(preview).toContainText("Index issue titles and summaries");
    await expect(preview).toContainText("Ready for agents");
  });

  test("shows a preview's words in a window too short for all of it", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 900, height: 320 });
    await openProject(page, "&layout=board");

    const card = page.getByRole("link", { name: /^PLAT-31:/u });
    const words = page.getByRole("tooltip").getByText(/^Pages poll today/u);

    // Scrolling the card into view stops a preview that is about to open.
    await expect(async () => {
      await page.mouse.move(0, 0);
      await card.hover();
      await expect(words).toBeAttached({ timeout: 1000 });
    }).toPass();

    expect(
      await words.evaluate((text) => text.scrollHeight - text.clientHeight),
    ).toBe(0);
  });

  test("keeps a card's preview when the pointer moves onto it", async ({
    page,
  }) => {
    await openProject(page, "&layout=board");
    await page.getByRole("link", { name: /^PLAT-21:/u }).hover();

    const preview = page.getByRole("tooltip");

    await expect(preview).toContainText("Index issue titles and summaries");

    // One step, straight across the gap between the card and the preview.
    const box = await preview.boundingBox();

    expect(box).not.toBeNull();
    await page.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + (box?.height ?? 0) / 2,
    );
    await page.waitForTimeout(500);

    // Checked once, not retried: a card that closed and opened again for
    // whatever is under the pointer would pass a waiting check.
    expect(await preview.isVisible()).toBe(true);
    expect(await preview.textContent()).toContain(
      "Index issue titles and summaries",
    );
  });

  test("never scrolls sideways on a phone", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openProject(page, "&layout=board&view=all");
    await page.getByRole("button", { name: "Show closed columns" }).click();
    await expect(column(page, "Cancelled")).toBeVisible();

    const overflow = await page
      .locator("html")
      .evaluate((root) => root.scrollWidth - root.clientWidth);

    expect(overflow).toBe(0);
  });
});
