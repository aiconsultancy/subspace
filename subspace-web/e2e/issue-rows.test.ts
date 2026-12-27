import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

/** Each page with issue rows, and an issue it lists. */
const lists = [
  ["My issues", `/issues/mine?${asAdmin}`, "PLAT-4"],
  ["Issues", `/issues?${asAdmin}&project=PLAT`, "PLAT-31"],
  ["Trackers", `/trackers?${asAdmin}&project=PLAT&layout=list`, "PLAT-7"],
  ["an issue’s sub-issues", `/issues/PLAT-7?${asAdmin}`, "PLAT-10"],
] as const;

/** From the narrowest phone to a wide desktop. */
const widths = Array.from({ length: 29 }, (_, step) => 320 + step * 40);

/** Room for the first words of a title that has to be cut short. */
const leastTitle = 110;

/** The rows whose title has lost its room, or whose contents do not fit. */
async function crushedRows(page: Page) {
  return page
    .getByRole("main")
    .locator('a:has(> [class*="grid-area:title"])')
    .evaluateAll(
      (rows, least) =>
        rows
          .filter((row) => {
            const title = row.querySelector(
              '[class*="grid-area:title"] > :last-child',
            );

            return (
              title === null ||
              title.clientWidth < Math.min(title.scrollWidth, least) ||
              row.scrollWidth > row.clientWidth
            );
          })
          .map((row) => row.textContent),
      leastTitle,
    );
}

for (const [pointer, use] of [
  ["a mouse", {}],
  ["touch", { isMobile: true, hasTouch: true }],
] as const) {
  test.describe(`issue rows with ${pointer}`, () => {
    test.use({ ...use, viewport: { width: 1440, height: 900 } });

    for (const [name, path, key] of lists) {
      test(`keep every title in ${name} readable at any width, with the menu open or closed`, async ({
        page,
      }) => {
        await page.goto(path);
        await expect(
          page.getByRole("main").getByText(key, { exact: true }),
        ).toBeVisible({ timeout: 15_000 });

        for (const width of widths) {
          await page.setViewportSize({ width, height: 900 });
          await expect
            .poll(async () => crushedRows(page), `the menu open at ${width} px`)
            .toStrictEqual([]);
        }

        await page.getByRole("button", { name: "Collapse menu" }).click();
        await expect(
          page.getByRole("button", { name: "Expand menu" }),
        ).toBeVisible();

        // Up to 640 px the menu is a drawer, open or closed over the page.
        for (const width of widths.filter((size) => size > 640)) {
          await page.setViewportSize({ width, height: 900 });
          await expect
            .poll(
              async () => crushedRows(page),
              `the menu closed at ${width} px`,
            )
            .toStrictEqual([]);
        }
      });
    }
  });
}
