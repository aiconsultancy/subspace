import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

const overview = "/projects/PLAT?as=admin&latency=0";

for (const theme of ["dark", "light"] as const) {
  test.describe(`a project's overview in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("shows the status, timeline, trackers and properties", async ({
      page,
    }) => {
      await page.goto(overview);

      await expect(page).toHaveTitle("Platform API · Subspace");
      await expect(
        page.getByRole("region", { name: /^Timeline/u }).getByText("Go-live"),
      ).toBeVisible();
      await expect(
        page
          .getByRole("region", { name: /^Open decisions/u })
          .getByRole("link", { name: /^D-00041-PLAT/u }),
      ).toBeVisible();
      await expect(
        page.getByRole("region", { name: "Trackers" }).getByRole("link"),
      ).toHaveCount(3);
      await expect(
        page
          .getByRole("complementary", { name: "Project properties" })
          .getByText("3 of 21 done"),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations with a document open", async ({ page }) => {
      // No fade-in, so colours are checked as they settle.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(overview);
      await page
        .getByRole("button", { name: /^Platform API architecture/u })
        .click();
      await expect(
        page.getByRole("dialog", { name: "Platform API architecture" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("the document viewer by keyboard", () => {
  test("opens, moves with the arrows, and closes with Escape", async ({
    page,
  }) => {
    await page.goto(overview);

    const tile = page.getByRole("button", {
      name: /^Platform API architecture/u,
    });

    await tile.focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("dialog", { name: "Platform API architecture" }),
    ).toBeVisible();

    await page.keyboard.press("ArrowRight");
    await expect(
      page.getByRole("dialog", { name: "Release checklist" }),
    ).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Focus goes back to the tile that opened the viewer.
    await expect(tile).toBeFocused();
  });

  test("opens the document's own page", async ({ page }) => {
    await page.goto(overview);
    await page
      .getByRole("button", { name: /^Platform API architecture/u })
      .click();
    await page.getByRole("link", { name: "Open page" }).click();

    await expect(page).toHaveTitle("Platform API architecture · Subspace");
  });
});

test.describe("a project's files", () => {
  test("adds a picked file, opens it, copies its reference and deletes it", async ({
    page,
    context,
  }) => {
    await context.grantPermissions(["clipboard-write"]);
    await page.goto(overview);

    const panel = page.getByRole("region", { name: /^Files/u });

    await panel.getByLabel("Add files").setInputFiles([
      {
        name: "plan.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Delivery plan\n"),
      },
    ]);

    const tile = panel.getByRole("button", { name: /^plan\.md/u });

    await expect(tile).toBeVisible();
    await expectNoViolations(page);

    await tile.click();
    await expect(page.getByRole("dialog")).toContainText("Delivery plan");
    await page.keyboard.press("Escape");

    await panel
      .getByRole("button", { name: "Copy reference for plan.md" })
      .click();
    await expect(page.getByText("Reference for plan.md copied.")).toBeVisible();

    await panel.getByRole("button", { name: "Delete plan.md" }).click();
    await page.getByRole("button", { name: "Delete file" }).click();
    await expect(page.getByText("plan.md deleted.")).toBeVisible();
    await expect(tile).toHaveCount(0);
  });
});
