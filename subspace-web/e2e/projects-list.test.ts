import { expect, test } from "@playwright/test";

import { expectNoViolations, sideways } from "./helpers.ts";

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
