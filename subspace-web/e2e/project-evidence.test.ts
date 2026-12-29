import { expect, test } from "@playwright/test";

import { expectNoViolations, expectTheme } from "./helpers.ts";

const asAdmin = "?as=admin&latency=0";

test("the project evidence row, screenshot and pull request each open their own target", async ({
  context,
  page,
}) => {
  const pullUrl = "https://example.com/marsh/tracker/pull/42";

  await context.route(pullUrl, async (route) => {
    await route.fulfill({
      contentType: "text/plain",
      body: "Example pull request",
    });
  });
  await page.goto(`/project-evidence${asAdmin}&project=PLAT`);

  const main = page.getByRole("main");

  const row = main.getByRole("article").filter({
    has: page.getByRole("link", { name: /^PLAT-31 /u }),
  });

  const [pull] = await Promise.all([
    page.waitForEvent("popup"),
    row
      .getByRole("link", { name: "example.com/marsh/tracker/pull/42" })
      .click(),
  ]);

  await expect(pull).toHaveURL(pullUrl);
  await pull.close();
  await expect(page).toHaveURL(/\/project-evidence/u);
  await row.getByRole("button", { name: /^live-update-before\.png/u }).click();
  await expect(
    page
      .getByRole("dialog")
      .getByRole("img", { name: "live-update-before.png" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await row.click({ position: { x: 8, y: 8 } });
  await expect(page).toHaveURL(/\/issues\/PLAT-31#issue-evidence$/u);
  const heading = page.getByRole("heading", { name: /^Evidence \d/u });

  await expect(heading).toBeInViewport({ ratio: 1 });
  await page.goto(`/issues/PLAT-31${asAdmin}#issue-evidence`);
  await expect(heading).toBeInViewport({ ratio: 1 });
});

test("an issue and tracker return to the filtered project Evidence after reload", async ({
  page,
}) => {
  const catalogue = "/projects/PLAT/evidence?state=open&q=live";

  await page.goto(`${catalogue}&as=admin&latency=0`);

  const back = page
    .getByRole("navigation", { name: "Breadcrumb" })
    .getByRole("link", { name: "Evidence", exact: true });

  await page.getByRole("link", { name: /^PLAT-31 /u }).click();
  await expect(page).toHaveURL(/\/issues\/PLAT-31.*#issue-evidence$/u);
  await page.reload();
  await expect(back).toHaveAttribute("href", catalogue);
  await back.click();
  await page.getByRole("link", { name: "Tracker evidence for PLAT-1" }).click();
  await expect(page).toHaveURL(/\/issues\/PLAT-1.*#issue-evidence$/u);
  await page.reload();
  await expect(back).toHaveAttribute("href", catalogue);
});

for (const theme of ["dark", "light"] as const) {
  test(`Project evidence supports the keyboard journey in ${theme}`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto(`/projects/PLAT${asAdmin}`);

    const action = page
      .getByRole("navigation", { name: "Platform API pages" })
      .getByRole("link", { name: "Evidence" });

    await expect(action).toBeVisible({ timeout: 12_000 });
    await action.focus();
    await page.keyboard.press("Enter");
    await expectTheme(page, theme);
    const menu = page.getByRole("navigation", { name: "Main menu" });

    await expect(page).toHaveURL(/\/projects\/PLAT\/evidence$/u);
    await expect(action).toHaveAttribute("aria-current", "page");
    await expect(
      menu.getByRole("link", { name: "Projects", exact: true }),
    ).toHaveAttribute("aria-current", "page");

    const group = page.getByRole("button", {
      name: /Live updates for the web app/u,
    });

    const main = page.getByRole("main");
    const issue = main.getByRole("link", { name: /^PLAT-31 /u });

    await expect(issue).toBeVisible();
    await expectNoViolations(page);
    await group.focus();
    await page.keyboard.press("Space");
    await expect(issue).toBeHidden();
    await page.keyboard.press("Tab");

    const tracker = main.getByRole("link", {
      name: "Tracker evidence for PLAT-1",
    });

    await expect(tracker).toBeFocused();
    await expect(tracker).toHaveAttribute(
      "href",
      "/issues/PLAT-1?project=PLAT&fromEvidence=true#issue-evidence",
    );
    await page.keyboard.press("Shift+Tab");
    await expect(group).toBeFocused();
    await page.keyboard.press("Space");
    await expect(issue).toBeVisible();

    const tile = main.getByRole("button", {
      name: /^live-update-before\.png/u,
    });

    await tile.focus();
    await page.keyboard.press("Enter");
    const viewer = page.getByRole("dialog");

    await expect(
      viewer.getByRole("img", { name: "live-update-before.png" }),
    ).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(
      viewer.getByRole("img", { name: "live-update-after.png" }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("button", {
        name: /update-stream\.png|dashboard-mock-up\.png/u,
      }),
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(tile).toBeFocused();
    await expect(
      main.getByRole("button", { name: /^dashboard-mock-up\.png/u }),
    ).toHaveCount(0);

    await issue.focus();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(
      /\/issues\/PLAT-31\?project=PLAT&fromEvidence=true#issue-evidence$/u,
    );
    const attachments = page.getByRole("region", { name: /^Attachments/u });

    await expect(
      attachments.getByRole("button", { name: /^dashboard-mock-up\.png/u }),
    ).toBeVisible();
    await expect(
      attachments.getByRole("button", {
        name: /^live-update-(before|after)\.png/u,
      }),
    ).toHaveCount(0);
  });
}
