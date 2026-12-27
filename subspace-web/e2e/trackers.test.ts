import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

const asAdmin = "as=admin&latency=0";
const liveUpdates = "Live updates for the web app";
const child = "Refresh open lists when a watched project changes";
const sibling = "Publish issue changes on the update stream";

test("expands a single tracker by keyboard and keeps the global choice", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem("subspace.issues.subIssues", "hidden");
  });
  await page.goto(`/trackers?${asAdmin}&project=PLAT&layout=list`);

  const toggle = page.getByRole("button", { name: "Sub-issues for PLAT-1" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("link", { name: new RegExp(child, "u") }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /Index issue titles and summaries/u }),
  ).toBeHidden();
  await expect(
    page.getByRole("button", { name: "Show sub-issues" }).first(),
  ).toBeVisible();
  await expectNoViolations(page);

  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("link", { name: new RegExp(child, "u") }),
  ).toBeHidden();
});

test("shows the parent of an assignee match and excludes other sub-issues", async ({
  page,
}) => {
  await page.goto(`/trackers?${asAdmin}&project=PLAT`);
  await expect(
    page.getByRole("link", { name: new RegExp(sibling, "u") }),
  ).toBeVisible();
  await page.getByRole("button", { name: /^Filters/u }).click();
  await page.getByRole("button", { name: /^Assignee/u }).click();
  await page.getByRole("menuitemcheckbox", { name: "Assigned to me" }).click();
  await page.keyboard.press("Escape");
  const filteredUrl = page.url();

  await expect(
    page.getByRole("link", { name: new RegExp(liveUpdates, "u") }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: new RegExp(child, "u") }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: new RegExp(sibling, "u") }),
  ).toBeHidden();
  await page.getByRole("link", { name: new RegExp(child, "u") }).click();
  await expect(page).toHaveURL(/\/issues\/PLAT-4/u);
  await page.goBack();
  await expect(page).toHaveURL(filteredUrl);
  await expect(
    page.getByRole("link", { name: new RegExp(liveUpdates, "u") }),
  ).toBeVisible();
});

test("keeps project scope and shows only tracker cards on the board", async ({
  page,
}) => {
  await page.goto(`/issues?${asAdmin}&project=MOB`);
  await page
    .getByRole("navigation", { name: "Main menu" })
    .getByRole("link", { name: "Trackers" })
    .click();
  // The Issues page has the same project picker, and shows until this one loads.
  await expect(
    page.getByRole("heading", { name: "Trackers", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Project" })).toHaveValue(
    "MOB",
  );
  await page.getByRole("combobox", { name: "Project" }).selectOption("PLAT");
  await expect(page).toHaveURL(/project=PLAT/u);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await expect(
    page.getByRole("link", { name: new RegExp(liveUpdates, "u") }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: new RegExp(child, "u") }),
  ).toBeHidden();
  await page.getByRole("button", { name: "List", exact: true }).click();
  await expect(
    page.getByRole("link", { name: new RegExp(child, "u") }),
  ).toBeVisible();
});

test("creates a tracker in the selected project", async ({ page }) => {
  await page.goto(`/trackers?${asAdmin}&project=PLAT&type=issue`);
  await expect(
    page.getByRole("link", { name: new RegExp(liveUpdates, "u") }),
  ).toBeVisible();
  await page.getByRole("button", { name: "New tracker" }).click();

  const drawer = page.getByRole("dialog", { name: "New tracker" });
  await expect(
    drawer.getByRole("combobox", { name: "Project" }).locator("option:checked"),
  ).toHaveText(/Platform API/u);
  await expect(drawer.getByRole("combobox", { name: "State" })).toHaveCount(0);
  await drawer
    .getByRole("textbox", { name: "Title" })
    .fill("Improve release notes");
  await drawer
    .getByRole("textbox", { name: "Summary" })
    .fill("The change list is hard to scan. Group related entries.");
  await drawer.getByRole("button", { name: "Create tracker" }).click();

  await expect(page).toHaveURL(/\/issues\/PLAT-\d+/u);
  await expect(
    page.getByText("Improve release notes", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText("Tracker", { exact: true }).first(),
  ).toBeVisible();
});

test("shows filtered empty results and respects read-only access", async ({
  page,
}) => {
  await page.goto("/trackers?as=viewer&latency=0&project=PLAT&q=nonexistent");
  await expect(
    page.getByRole("heading", { name: "No trackers match" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "New tracker" })).toHaveCount(
    0,
  );
  await expect(page.getByText(/You can view Platform API/u)).toBeVisible();
});
