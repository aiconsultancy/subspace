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

/** An issue's row, which is one link that ends with the issue's people. */
const rowName = /[A-Z]+-\d+ .*Assignee: /;

/** Each row's room, and how the row uses it. */
async function readRows(page: Page) {
  return page
    .getByRole("main")
    .getByRole("link", { name: rowName })
    .evaluateAll((rows) =>
      rows.map((row) => {
        const part = (name: string) =>
          [...row.children].find(
            (child) =>
              row.ownerDocument.defaultView?.getComputedStyle(child)
                .gridRowStart === name,
          );

        const title = part("title")?.lastElementChild;
        const key = part("key");
        const box = row.getBoundingClientRect();
        const state = part("state")?.getBoundingClientRect();

        // The line from a parent's icon to its sub-issues. A nested row has
        // more lines, so only a row at the top of a list can be asked for it.
        const stem = [...row.children].find(
          (child) =>
            row.ownerDocument.defaultView?.getComputedStyle(child).position ===
              "absolute" && child.getClientRects().length > 0,
        );

        return {
          text: row.textContent,
          room: row.clientWidth,
          overflows: row.scrollWidth > row.clientWidth,
          title: title?.clientWidth ?? 0,
          fullTitle: title?.scrollWidth ?? Infinity,
          stacked:
            (title?.getBoundingClientRect().top ?? 0) >=
            (key?.getBoundingClientRect().bottom ?? Infinity),
          dated: (part("date")?.getClientRects().length ?? 0) > 0,
          height: box.height,
          stateMiddle: state ? state.top + state.height / 2 : Infinity,
          stemToEdge: stem
            ? Math.round(box.bottom - stem.getBoundingClientRect().bottom)
            : null,
        };
      }),
    );
}

/** The rows whose title has lost its room, or whose contents do not fit. */
async function crushedRows(page: Page) {
  const rows = await readRows(page);

  if (rows.length === 0) return ["no rows at all"];

  return rows
    .filter(
      (row) => row.overflows || row.title < Math.min(row.fullTitle, leastTitle),
    )
    .map((row) => row.text);
}

for (const [pointer, limit, step, use] of [
  ["a mouse", 640, 30, {}],
  ["touch", 880, 22, { isMobile: true, hasTouch: true }],
] as const) {
  test.describe(`issue rows with ${pointer}`, () => {
    test.use({ ...use, viewport: { width: 1440, height: 900 } });

    for (const [name, path, key] of lists) {
      test(`keep every title in ${name} readable at any width, with the menu open or closed`, async ({
        page,
      }) => {
        // Some fifty window sizes, one after another.
        test.slow();
        await page.goto(path);
        await expect(
          page.getByRole("main").getByText(key, { exact: true }),
        ).toBeVisible();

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

    test(`stack in less than ${limit} px, and give up the date first`, async ({
      page,
    }) => {
      await page.goto(`/issues?${asAdmin}&project=PLAT`);

      const row = page
        .getByRole("main")
        .getByRole("link", { name: /PLAT-7 .*Assignee: / });

      await expect(row).toBeVisible();

      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await expect
          .poll(async () => {
            const rows = await readRows(page);

            return (
              rows.length > 0 &&
              rows.every(
                ({ room, stacked, dated }) =>
                  stacked === room < limit &&
                  dated === room >= Math.max(limit, 720),
              )
            );
          }, `at ${width} px`)
          .toBe(true);
      }

      // The widest window is the last, and there only touch spells people out.
      const people = row.getByText(/ · for /);

      await expect(people).toBeVisible({ visible: pointer === "touch" });
      await page.setViewportSize({ width: 390, height: 900 });
      await expect(people).toBeVisible();
    });

    test("keep a nested tracker's title, arrow and line in place", async ({
      page,
    }) => {
      await page.goto(`/issues?${asAdmin}&project=PLAT`);

      const main = page.getByRole("main");
      const row = main.getByRole("link", { name: /PLAT-1 .*Assignee: / });
      const arrow = main.getByRole("button", { name: "Sub-issues for PLAT-1" });

      /** The row as it is, and as it would be four levels down. */
      const read = async (depth: number) => {
        await row.evaluate((element, level) => {
          element.style.setProperty("--row-depth", String(level));
        }, depth);

        const rows = await readRows(page);
        const box = await arrow.boundingBox();

        const found = rows.find(({ text }) =>
          /^\D*PLAT-1(?!\d)/.test(text ?? ""),
        );

        return (
          found && {
            title: found.title >= Math.min(found.fullTitle, leastTitle),
            arrow:
              Math.abs(
                (box?.y ?? 0) + (box?.height ?? 0) / 2 - found.stateMiddle,
              ) < 3,
            wrapped: !found.stacked && found.height > 45,
            stemToEdge: found.stemToEdge,
          }
        );
      };

      await expect(row).toBeVisible();

      for (const [width, depth, wrapped, stemToEdge] of [
        [1440, 0, false, 0],
        [limit + 260, 4, true, 0],
        [390, 0, false, null],
        [390, 4, false, null],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        await expect
          .poll(async () => read(depth), `at ${width} px, ${depth} levels down`)
          .toStrictEqual({ title: true, arrow: true, wrapped, stemToEdge });
      }
    });

    test("indent a sub-issue by the row's room", async ({ page }) => {
      await page.goto(`/issues?${asAdmin}&project=PLAT`);

      const indent = async () => {
        const [parent, child] = await Promise.all(
          ["PLAT-7", "PLAT-10"].map(async (key) =>
            page
              .getByRole("main")
              .getByText(key, { exact: true })
              .boundingBox(),
          ),
        );

        return Math.round((child?.x ?? 0) - (parent?.x ?? 0));
      };

      for (const [width, expected] of [
        [1440, 30],
        [1000, step],
        [390, 22],
      ] as const) {
        await page.setViewportSize({ width, height: 900 });
        await expect.poll(indent, `at ${width} px`).toBe(expected);
      }
    });
  });
}

test.describe("issue rows with the menu closed", () => {
  test("show as many labels in a row at any window it fits on one line", async ({
    page,
  }) => {
    await page.goto(`/issues?${asAdmin}&project=PLAT`);
    await page.getByRole("button", { name: "Collapse menu" }).click();

    const more = page
      .getByRole("main")
      .getByRole("link", { name: /PLAT-31 .*Assignee: / })
      .getByText(/^\+\d+ more labels: /);

    // Just under and just over the width at which the board's cards change.
    for (const width of [1440, 780, 740]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(more, `at ${width} px`).toBeVisible();
    }
  });
});
