import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

const asAdmin = "as=admin&latency=0";

for (const theme of ["dark", "light"] as const) {
  test.describe(`an issue document in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("shows the latest revision with its reviews and approval", async ({
      page,
    }) => {
      await page.goto(`/documents/PLAT-DOC-4?${asAdmin}`);

      await expect(page).toHaveTitle("PLAT-DOC-4 · Subspace");
      await expect(
        page.getByText("The required reviews for revision 5 are met."),
      ).toBeVisible();
      await expect(
        page
          .getByRole("region", { name: "Reviews and approval" })
          .getByRole("link", { name: "D-00041-PLAT" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("shows an older revision with its notice", async ({ page }) => {
      await page.goto(`/documents/PLAT-DOC-4?revision=3&${asAdmin}`);

      await expect(
        page.getByText("This is revision 3. The latest is revision 5."),
      ).toBeVisible();
      await expect(
        page.getByText("Revision 3 is missing 1 required review."),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("an issue document by keyboard", () => {
  test("moves between revisions and back to the latest", async ({ page }) => {
    await page.goto(`/documents/PLAT-DOC-4?${asAdmin}`);

    const revisions = page.getByRole("complementary", { name: "Revisions" });

    await revisions.getByRole("link", { name: "Revision 3" }).focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/revision=3/u);
    await expect(
      revisions.getByRole("link", { name: "Revision 3" }),
    ).toHaveAttribute("aria-current", "page");

    await page.getByRole("link", { name: "Read revision 5" }).focus();
    await page.keyboard.press("Enter");

    await expect(page).not.toHaveURL(/revision=/u);
    await expect(
      page.getByText("The required reviews for revision 5 are met."),
    ).toBeVisible();
  });

  test("says when a revision is not available", async ({ page }) => {
    await page.goto(`/documents/PLAT-DOC-4?revision=abc&${asAdmin}`);

    await expect(
      page.getByRole("heading", { name: "Revision abc isn’t available" }),
    ).toBeVisible();
    await page
      .getByRole("link", { name: "Read revision 5, the latest" })
      .focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { level: 2, name: /Session storage design/u }),
    ).toBeVisible();
  });
});

test("opens a project's document from its ID alone", async ({ page }) => {
  const id = "00000000-0000-4000-8000-000000000902";

  await page.goto("about:blank");
  await page.goto(`/documents/${id}?${asAdmin}`);

  // The first load can be slow.
  await expect(
    page.getByRole("heading", { level: 1, name: "Release checklist" }),
  ).toBeVisible({ timeout: 15_000 });
  await expect(page).toHaveURL(
    new RegExp(`/projects/PLAT/documents/${id}`, "u"),
  );
  await expect(page).toHaveTitle("Release checklist · Subspace");

  // The address by ID leaves no step of its own to go back through.
  await page.goBack();
  await expect(page).toHaveURL("about:blank");
});

test("the question about a draft gives focus back, and then to the page", async ({
  page,
}) => {
  await page.goto(`/documents/PLAT-DOC-4?${asAdmin}`);
  await page.getByRole("button", { name: "Edit document" }).click();

  const discard = page.getByRole("button", { name: "Discard draft" });
  const question = page.getByRole("alertdialog");

  // The button waits while a save runs.
  const ask = async () =>
    expect(async () => {
      await discard.press("Enter");
      await expect(question).toBeVisible({ timeout: 1000 });
    }).toPass();

  await page
    .getByRole("textbox", { name: "Markdown content" })
    .fill("Half a thought.");
  await ask();
  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  await expect(page.getByText("Saved privately")).toBeVisible();
  await expect(discard).toBeFocused();

  await ask();
  await question.getByRole("button", { name: "Discard" }).press("Enter");
  await expect(
    page.getByRole("button", { name: "Edit document" }),
  ).toBeVisible();
  await expect(page.getByRole("main")).toBeFocused();
});
