import { expect, test } from "@playwright/test";

import { expectNoViolations, sideways } from "./helpers.ts";

import type { Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";
const platform = "00000000-0000-4000-8000-000000000101";

/** The project pages, and text of each that shows once it has loaded. */
const screens = [
  [`/projects${asAdmin}`, "3 of 21 done"],
  [`/projects${asAdmin}&initiative=${platform}`, "3 of 21 done"],
  [`/projects/PLAT${asAdmin}`, "GitHub repositories"],
  [`/projects/PLAT/settings${asAdmin}`, "Issue workflow"],
] as const;

for (const theme of ["dark", "light"] as const) {
  test.describe(`the projects list in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("lists the projects with their progress", async ({ page }) => {
      await page.goto(`/projects${asAdmin}`);

      await expect(page).toHaveTitle("Projects · Subspace");
      await expect(
        page.getByRole("progressbar", { name: "Platform API issues done" }),
      ).toHaveAttribute("aria-valuetext", "3 of 21 done");
      await expect(
        page.getByRole("link", { name: "Mobile app" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test("opens a project by keyboard", async ({ page }) => {
  await page.goto(`/projects${asAdmin}`);

  const project = page
    .getByRole("region", { name: "Projects" })
    .getByRole("link", { name: "Platform API" });

  await expect(project).toBeVisible();
  await page.getByRole("main").focus();
  await page.keyboard.press("Tab");
  await expect(project).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/\/projects\/PLAT$/u);
  await expect(page).toHaveTitle("Platform API · Subspace");
});

test("moves through a phone's top bar in the order it shows", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects${asAdmin}`);
  await page.getByRole("button", { name: "Open menu" }).focus();

  for (const name of [
    "Search workspace",
    /^Account:/u,
    "Document types",
    "Archived projects",
  ]) {
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name })).toBeFocused();
  }

  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Platform API" })).toBeFocused();
});

test("labels each project's values where the table is stacked", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/projects${asAdmin}`);

  const project = page.getByRole("row", { name: /^Platform API PLAT/u });

  for (const name of [
    "Initiative Platform launch",
    "Status Started",
    "Health On track",
    "Start 1 Oct 2026",
    "Target 29 Jan 2027",
  ])
    await expect(project.getByRole("cell", { name })).toBeVisible();

  await expectNoViolations(page);
});

for (const width of [1440, 1280, 1100, 820, 390, 375, 320])
  test(`the project pages never scroll sideways at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });

    for (const [address, content] of screens) {
      await page.goto(address);
      await expect(
        page.getByRole("main").getByText(content).first(),
      ).toBeVisible();
      expect(await sideways(page), address).toBe(0);
    }
  });

/** Gives both sample projects the widest ordinary values, and reads them again. */
async function widenProjects(page: Page) {
  await page.evaluate(`Promise.all([
    import("/src/mocks/handlers/project-store.ts"),
    import("/src/mocks/state.ts"),
  ]).then(([{ projects, saveProject }, { emitLive }]) => {
    const dates = { startDate: "2026-09-28", targetDate: "2027-09-30" };
    saveProject(projects[0], {
      ...dates, name: "Notification delivery", status: "completed",
      health: null, leadName: "Samantha Richardson",
    });
    saveProject(projects[1], {
      ...dates, name: "Internationalisation", status: "canceled",
      health: "offTrack", leadName: "Jo Bloggs", leadAvailable: false,
    });
    emitLive({ event: "accessChanged", data: {} });
  })`);
}

for (const menu of ["open", "collapsed"] as const)
  test(`wide project rows fit at every width with the menu ${menu}`, async ({
    page,
  }) => {
    await page.goto(`/projects${asAdmin}`);
    await expect(page.getByText("3 of 21 done")).toBeVisible();
    await expect(page.getByText("Live updates on")).toBeVisible();
    await widenProjects(page);

    await expect(page.getByText("Jo Bloggs (former member)")).toBeVisible();

    if (menu === "collapsed")
      await page.getByRole("button", { name: "Collapse menu" }).click();

    for (let width = 1440; width >= 320; width -= 20) {
      await page.setViewportSize({ width, height: 900 });
      await expect.poll(async () => sideways(page), `${width} px`).toBe(0);
    }
  });
