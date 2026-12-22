import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";

async function openProject(page: Page, query = "&project=PLAT") {
  await page.goto(`/issues${asAdmin}${query}`);
  await expect(page.getByText("Live updates for the web app")).toBeVisible();
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`project issues in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openProject(page);

      await expectNoViolations(page);
    });

    test("has no violations for a viewer", async ({ page }) => {
      await page.goto("/issues?as=viewer&latency=0&project=PLAT");
      await expect(page.getByText(/You can view Platform API/u)).toBeVisible();
      await expect(
        page.getByText("Live updates for the web app"),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("project issues by keyboard", () => {
  test("changes view and project", async ({ page }) => {
    await openProject(page);

    await page.getByRole("button", { name: "Backlog" }).focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/view=backlog/u);
    await expect(
      page.getByText("Search across issues and decisions"),
    ).toBeVisible();

    await page.getByRole("combobox", { name: "Project" }).selectOption("MOB");
    await expect(page).toHaveURL(/project=MOB/u);
    await expect(
      page.getByText("Tell people what is waiting to sync"),
    ).toBeVisible();
  });

  test("folds a closed group and unfolds it", async ({ page }) => {
    await openProject(page, "&project=PLAT&view=all");

    const cancelled = page.locator("summary", { hasText: "Cancelled" });

    await expect(page.getByRole("link", { name: /PLAT-15/u })).toBeHidden();
    await cancelled.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("link", { name: /PLAT-15/u })).toBeVisible();
  });

  test("hides sub-issues and says how many", async ({ page }) => {
    await openProject(page);
    await page.getByRole("button", { name: "Hide sub-issues" }).click();

    await expect(
      page.getByText(/matching sub-issues are hidden/u),
    ).toBeVisible();
    await page.getByRole("button", { name: "Show sub-issues" }).first().click();
    await expect(page.getByRole("link", { name: /PLAT-31/u })).toBeVisible();
  });

  test("filters by owner", async ({ page }) => {
    await openProject(page);
    await page.getByRole("button", { name: /^Filters/u }).click();

    const owner = page.getByRole("button", { name: /^Owner/u });
    // A row's name also names its parent, so find each row by its address.
    const row = (key: string) => page.locator(`a[href="/issues/${key}"]`);

    await owner.click();
    const mine = page.getByRole("menuitemcheckbox", { name: "Owned by me" });
    await mine.click();
    await expect(row("PLAT-4")).toBeHidden();
    await expect(row("PLAT-1")).toBeVisible();

    await mine.click();
    await page.getByRole("menuitemcheckbox", { name: "Rui Barros" }).click();
    await expect(row("PLAT-4")).toBeVisible();
    await expect(row("PLAT-1")).toBeHidden();
  });
});

test.describe("creating an issue with files", () => {
  test("sends the chosen file once the issue exists, and shows it there", async ({
    page,
  }) => {
    await openProject(page);
    await page.getByRole("button", { name: "New issue" }).click();

    const drawer = page.getByRole("dialog", { name: "New issue" });

    await drawer
      .getByRole("textbox", { name: "Title" })
      .fill("Show who is typing");
    await drawer
      .getByRole("textbox", { name: "Summary" })
      .fill("People can't tell a reply is coming. Show who is typing.");
    // With the draft complete, Add files opens the picker without sending.
    const chooser = page.waitForEvent("filechooser");

    await drawer.getByRole("button", { name: "Add files" }).click();
    await (
      await chooser
    ).setFiles({
      name: "typing-notes.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Typing notes\n"),
    });
    await expect(
      drawer.getByRole("list", { name: "Files to add" }),
    ).toContainText("typing-notes.md");
    await expectNoViolations(page);

    await drawer.getByRole("button", { name: "Create issue" }).click();

    const panel = page.getByRole("region", { name: /^Attachments/u });
    const tile = panel.getByRole("button", { name: /^typing-notes\.md/u });

    await expect(tile).toBeVisible();
    await tile.click();
    await expect(page.getByRole("dialog")).toContainText("Typing notes");
  });
});

test("Issues and My issues remember the same project and can show every project", async ({
  page,
}) => {
  await page.goto("/issues?as=admin&latency=0", {
    waitUntil: "domcontentloaded",
  });
  const project = page.getByRole("combobox", { name: "Project" });
  const rail = page.getByRole("navigation", { name: "Main menu" });

  await project.selectOption("MOB");
  await expect(page).toHaveURL(/project=MOB/u);
  await rail.getByRole("link", { name: "My issues" }).click();
  await expect(project).toHaveValue("MOB");
  await project.selectOption("all");
  await expect(page).toHaveURL(/project=all/u);

  await rail.getByRole("link", { name: "Issues", exact: true }).click();
  await expect(project).toHaveValue("all");
  await expect(
    page.getByRole("button", { name: "Board", exact: true }),
  ).toHaveCount(0);

  await project.selectOption("PLAT");
  await expect(
    page.getByRole("button", { name: "Board", exact: true }),
  ).toBeVisible();
});
