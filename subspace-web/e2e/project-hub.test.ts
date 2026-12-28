import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

const tabs = (page: Page) =>
  page
    .getByRole("navigation", { name: "Platform API pages" })
    .getByRole("link");

for (const theme of ["dark", "light"] as const) {
  test(`a project's tabs work by keyboard in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto(`/projects/PLAT?${asAdmin}`);
    await expect(page.getByRole("region", { name: "Trackers" })).toBeVisible({
      timeout: 15_000,
    });
    await expectNoViolations(page);

    await tabs(page).filter({ hasText: "Issues" }).focus();
    await page.keyboard.press("Tab");
    await expect(tabs(page).filter({ hasText: "Decisions" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/decisions\?project=PLAT$/u);
    await expect(
      tabs(page).and(page.locator("[aria-current=page]")),
    ).toHaveText("Decisions");
    await expectNoViolations(page);
  });
}

for (const [name, viewport] of [
  ["a narrow phone", { width: 320, height: 700 }],
  ["a phone turned sideways", { width: 667, height: 375 }],
] as const) {
  test(`every tab is on screen on ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/projects/PLAT/settings?${asAdmin}`);
    await expect(tabs(page)).toHaveCount(6, { timeout: 15_000 });

    for (const tab of await tabs(page).all())
      await expect(tab).toBeInViewport({ ratio: 1 });
  });
}

/** Where an element is drawn, by its edges. */
async function edges(locator: Locator) {
  return locator.evaluate((element) => {
    const { left, right, top, bottom, width } = element.getBoundingClientRect();

    return { left, right, top, bottom, width };
  });
}

/** Logs a proposal in the page that is open, so that it stays until a reload. */
async function propose(page: Page, title: string) {
  await page.getByRole("button", { name: "Log a decision" }).click();

  const dialog = page.getByRole("dialog", { name: "Log a decision" });

  await dialog.getByRole("radio", { name: "Proposed" }).check();
  await dialog.getByLabel("Title").fill(title);
  await dialog
    .getByLabel("Decision", { exact: true })
    .fill("As the title says.");
  await dialog.getByLabel("Link or reference").fill("Planning call");
  await dialog.getByRole("button", { name: "Log decision" }).click();
  await expect(dialog).toBeHidden();
}

test("a decision's title has the room it needs in the log and on the overview", async ({
  page,
}) => {
  const word = "connectionpool".repeat(6);
  const row = page.getByRole("listitem").filter({ hasText: word });
  const title = row.getByText(word);
  const status = row.getByText("Proposed", { exact: true });

  await page.goto(`/decisions?project=PLAT&${asAdmin}`);
  await propose(page, `Rename ${word}`);
  await page.getByRole("link", { name: "PLAT · Platform API" }).click();

  for (const name of ["Overview", "Decisions"]) {
    const tab = tabs(page).filter({ hasText: name });

    await tab.click();
    // The same row is on both pages, so wait for the one asked for.
    await expect(tab).toHaveAttribute("aria-current", "page");

    for (const width of [320, 667, 981, 1024]) {
      await page.setViewportSize({ width, height: 700 });

      const [list, text, pill] = await Promise.all([
        edges(row),
        edges(title),
        edges(status),
      ]);

      const where = `${name} at ${width} px`;

      // The long word breaks inside the row, clear of the status.
      expect(text.right, where).toBeLessThan(list.right);
      expect(
        text.right <= pill.left || text.top >= pill.bottom,
        where,
      ).toBeTruthy();
      expect(text.width, where).toBeGreaterThan(list.width * 0.6);
    }
  }
});

test("a settings link stops its section below the top bar on a narrow phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(`/projects/PLAT/settings?${asAdmin}`);
  await page
    .getByRole("navigation", { name: "Project settings sections" })
    .getByRole("link", { name: "Planning" })
    .click({ timeout: 15_000 });

  // How far the section starts below the bar that stays at the top.
  const gap = async () => {
    const bar = await page.getByRole("banner").boundingBox();
    const section = await page.locator("#planning").boundingBox();

    return (section?.y ?? 0) - (bar?.y ?? 0) - (bar?.height ?? 0);
  };

  await expect.poll(gap).toBeLessThan(60);
  await expect.poll(gap).toBeGreaterThan(0);
});
