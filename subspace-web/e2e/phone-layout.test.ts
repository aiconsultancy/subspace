import { expect, test } from "@playwright/test";

import type { Locator, Page } from "@playwright/test";

const width = 320;

/** A small phone turned sideways. */
const sideways = { width: 667, height: 375 };

const asAdmin = "as=admin&latency=0";
const initiative = "00000000-0000-4000-8000-000000000101";

/** Every signed-in page, with the title its top bar shows once it has loaded. */
const pages = [
  ["/inbox?as=contributor&latency=0", "Inbox"],
  [`/issues/mine?${asAdmin}`, "My issues"],
  [`/channels?${asAdmin}`, "Channels"],
  [`/channels/comms?${asAdmin}`, "Channels"],
  [`/issues?project=PLAT&${asAdmin}`, "Issues"],
  [`/issues?project=PLAT&layout=board&${asAdmin}`, "Issues"],
  [`/issues/PLAT-31?${asAdmin}`, "PLAT-31"],
  [`/trackers?project=PLAT&${asAdmin}`, "Trackers"],
  [`/decisions?${asAdmin}`, "Decisions"],
  [`/decisions/D-00041-PLAT?${asAdmin}`, "D-00041-PLAT"],
  [`/projects?${asAdmin}`, "Projects"],
  [`/projects?initiative=${initiative}&${asAdmin}`, "Platform launch"],
  [`/projects/PLAT?${asAdmin}`, "Platform API"],
  [`/projects/PLAT/settings?${asAdmin}`, "Project settings"],
  [`/documents?project=PLAT&${asAdmin}`, "Documents"],
  [`/documents/PLAT-DOC-4?${asAdmin}`, "PLAT-DOC-4"],
  [`/project-evidence?project=PLAT&${asAdmin}`, "Project evidence"],
  [`/admin/people?${asAdmin}`, "People"],
  [`/admin/access?api=organisation&${asAdmin}`, "Initiatives and access"],
  [`/admin/fleet-access?${asAdmin}`, "Fleet access"],
  [`/admin/fleet-activity?${asAdmin}`, "Fleet activity"],
] as const;

/** A page that is too wide also widens a phone's layout. */
async function expectPageWidth(page: Page, expected: number) {
  await expect
    .poll(async () => page.locator("html").evaluate((root) => root.scrollWidth))
    .toBe(expected);
}

/** The title is not cut short. */
async function expectWholeTitle(heading: Locator) {
  await expect
    .poll(async () =>
      heading.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBe(0);
}

/** Tables too wide for the screen, which people would have to scroll sideways. */
async function sidewaysTables(page: Page) {
  return page
    .getByRole("main")
    .locator("section:has(> table)")
    .evaluateAll((regions) =>
      regions
        .filter((region) => region.scrollWidth > region.clientWidth)
        .map((region) => region.getAttribute("aria-label")),
    );
}

/** A focused field whose text is under 16 px makes iOS zoom the page in. */
async function expectNoZoomingFields(page: Page) {
  const fields = await page
    .locator(
      "input:not([type=checkbox], [type=radio], [type=file]), select, textarea",
    )
    .all();

  await Promise.all(
    fields.map(async (field) => expect(field).toHaveCSS("font-size", "16px")),
  );
}

/** Opens a page and waits for its title; the first load can be slow. */
async function open(page: Page, path: string, title: string) {
  await page.goto(path);

  const heading = page.getByRole("banner").getByRole("heading", { level: 1 });

  await expect(heading).toHaveText(title, { timeout: 15_000 });

  return heading;
}

test.describe("on the narrowest phone", () => {
  test.use({
    viewport: { width, height: 700 },
    isMobile: true,
    hasTouch: true,
  });

  for (const [path, title] of pages) {
    test(`${path.replace(/[?&](?:as|latency)=.*$/u, "")} fits the screen`, async ({
      page,
    }) => {
      await open(page, path, title);
      await expect(page.getByRole("status", { name: /^Loading/u })).toHaveCount(
        0,
      );

      await expectPageWidth(page, width);
      await expect(sidewaysTables(page)).resolves.toStrictEqual([]);
      await expectNoZoomingFields(page);
    });
  }

  for (const [path, title] of [
    [`/projects?${asAdmin}`, "Projects"],
    [`/projects/PLAT?${asAdmin}`, "Platform API"],
    [`/projects/PLAT/settings?${asAdmin}`, "Project settings"],
    [`/admin/people?${asAdmin}`, "People"],
  ] as const) {
    test(`several actions leave room for the title “${title}”, either way up`, async ({
      page,
    }) => {
      const heading = await open(page, path, title);

      await expectWholeTitle(heading);

      // Sideways, the menu stays open beside the page.
      await page.setViewportSize(sideways);
      await expect(
        page.getByRole("button", { name: "Collapse menu" }),
      ).toBeVisible();
      await expectWholeTitle(heading);
      await expectPageWidth(page, sideways.width);
      await expect(sidewaysTables(page)).resolves.toStrictEqual([]);
    });
  }
});
