import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

async function open(page: Page, identifier: string, query = asAdmin) {
  await page.goto(`/decisions/${identifier}?${query}`);
  await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`a decision in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no violations on a proposal, with an editor open", async ({
      page,
    }) => {
      await open(page, "D-00042-PLAT");
      await expect(page).toHaveTitle(/^D-00042-PLAT/u);
      await expect(page.getByText("History", { exact: true })).toBeVisible();
      await expectNoViolations(page);

      await page
        .getByRole("button", { name: "Set primary issue" })
        .press("Enter");
      await expect(page.getByLabel("Primary issue")).toBeFocused();
      await expectNoViolations(page);
    });

    test("has no violations on answered, approval and missing decisions", async ({
      page,
    }) => {
      await open(page, "D-00038-PLAT");
      await expect(page.getByText("Changed status and notes")).toBeVisible();
      await expectNoViolations(page);

      await open(page, "D-00041-PLAT");
      await expectNoViolations(page);

      await page.goto(`/decisions/D-09999-PLAT?${asAdmin}`);
      await expect(
        page.getByRole("heading", { name: "Decision not found" }),
      ).toBeVisible();
      await expectNoViolations(page);
    });

    test("fits the custom answer and changes on a narrow screen", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, "D-00035-PLAT");
      const outcome = page.getByRole("region", { name: "Outcome" });
      const changes = page.getByRole("region", { name: "Answer changes" });
      await expect(outcome).toContainText("Use cursors for live lists");
      await expect(changes).toContainText("Opaque cursors");

      for (const section of [outcome, changes]) {
        expect(
          await section.evaluate(
            (element) => element.scrollWidth <= element.clientWidth,
          ),
        ).toBe(true);
      }

      await expectNoViolations(page);
    });

    test("has no violations for a viewer", async ({ page }) => {
      await open(page, "D-00031-PLAT", "as=viewer&latency=0");
      await expect(
        page.getByText("This decision was superseded."),
      ).toBeVisible();
      await expectNoViolations(page);
    });
  });
}

test.describe("a decision by keyboard", () => {
  test("answers with the arrow keys and moves to the outcome", async ({
    page,
  }) => {
    await open(page, "D-00042-PLAT");

    await page.getByRole("radio", { name: /Expire after 30 days/u }).focus();
    await page.keyboard.press("ArrowDown");
    await expect(
      page.getByRole("radio", { name: /Rotate on demand only/u }),
    ).toBeChecked();

    await page.keyboard.press("Tab");
    await expect(page.getByLabel("Comment (optional)")).toBeFocused();
    await page.keyboard.type("Fine for now.");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Second line.");

    await page.getByRole("button", { name: "Answer" }).press("Enter");
    await expect(
      page.getByRole("heading", {
        name: "You answered: Rotate on demand only",
      }),
    ).toBeFocused();
  });

  test("opens and cancels an editor, returning focus", async ({ page }) => {
    await open(page, "D-00042-PLAT");

    const opener = page.getByRole("button", { name: "Change assignment" });

    await opener.press("Enter");
    await expect(page.getByLabel("Assign to")).toBeFocused();
    await page.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(opener).toBeFocused();

    await page
      .getByRole("button", { name: "Withdraw proposal" })
      .press("Enter");
    await expect(page.getByLabel("Reason for withdrawal")).toBeFocused();
    await page.keyboard.type("Overtaken.");
    await page
      .getByRole("button", { name: "Confirm withdrawal" })
      .press("Enter");
    await expect(
      page.getByRole("heading", { name: "Proposal withdrawn" }),
    ).toBeFocused();
  });
});

for (const width of [390, 320])
  test(`wraps long pull requests in a title at ${width} px`, async ({
    page,
  }) => {
    const repository =
      "example-organisation/customer-notification-delivery-service";

    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/decisions?${asAdmin}`);

    const row = page.getByRole("link", { name: /^D-00042-PLAT/u });

    await expect(row).toBeVisible();
    // The mock knows #123 only.
    await page.evaluate(
      `import("/src/mocks/handlers/decisions-store.ts").then(({ allRecords, saveRecord }) => {
        const record = allRecords().find(({ identifier }) => identifier === "D-00042-PLAT");

        saveRecord({ ...record, title: "Ship ${repository}#123 before https://github.com/${repository}/pull/124." });
      })`,
    );
    await row.click();

    const title = page.getByRole("heading", { level: 2, name: /^Ship/u });

    await expect(
      title.getByRole("link", { name: `${repository}#123` }),
    ).toBeVisible();
    await expect(title).toContainText(`${repository}/pull/124.`);
    await expect
      .poll(async () =>
        page
          .locator("html")
          .evaluate((root) => root.scrollWidth - root.clientWidth),
      )
      .toBe(0);
  });

for (const width of [1100, 390])
  test(`keeps a pull request in a table on one line at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/decisions?${asAdmin}`);

    const row = page.getByRole("link", { name: /^D-00042-PLAT/u });

    await expect(row).toBeVisible();
    await page.evaluate(
      `import("/src/mocks/handlers/decisions-store.ts").then(({ allRecords, saveRecord }) => {
        const record = allRecords().find(({ identifier }) => identifier === "D-00042-PLAT");

        saveRecord({
          ...record,
          decision: "| PR | Change |\\n| --- | --- |\\n| marsh/tracker#47 | PLAT-2: ${"agents renew their tokens before they expire. ".repeat(4)}|",
        });
      })`,
    );
    await row.click();

    const height = async (name: string) => {
      const tile = page.getByRole("table").getByRole("link", { name });
      const box = await tile.boundingBox();

      return box?.height;
    };

    await expect(page.getByRole("table").getByRole("link")).toHaveCount(2);
    // An issue's tile never breaks, so it is one line high.
    expect(await height("marsh/tracker#47")).toBe(await height("PLAT-2"));
    expect(
      await page
        .locator("html")
        .evaluate((root) => root.scrollWidth - root.clientWidth),
    ).toBe(0);
  });
