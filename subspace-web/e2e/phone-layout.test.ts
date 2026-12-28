import { expect, test } from "@playwright/test";

import { expectBelowTopBar } from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const width = 320;

/** A small phone turned sideways. */
const sideways = { width: 667, height: 375 };

const asAdmin = "as=admin&latency=0";
const initiative = "00000000-0000-4000-8000-000000000101";
const document = "00000000-0000-4000-8000-000000000901";
const principles = "00000000-0000-4000-8000-000000000905";
const fleet = "00000000-0000-4000-8000-000000000040";
const channel = "00000000-0000-4000-8000-000000070001";

/**
 * Every signed-in page, with the title its top bar shows once it has loaded
 * and the name of its table of people or projects, if it has one.
 */
const pages: readonly (readonly [
  path: string,
  title: string,
  table?: string,
])[] = [
  [`/?${asAdmin}`, "Needs you"],
  ["/inbox?as=contributor&latency=0", "Inbox"],
  [`/issues/mine?${asAdmin}`, "My issues"],
  [`/channels?${asAdmin}`, "Channels"],
  [`/channels/comms?${asAdmin}`, "Channels"],
  [`/channels/${fleet}/${channel}?${asAdmin}`, "Channels"],
  [`/issues?project=PLAT&${asAdmin}`, "Issues"],
  [`/issues?project=PLAT&layout=board&${asAdmin}`, "Issues"],
  [`/issues/PLAT-31?${asAdmin}`, "PLAT-31"],
  [`/trackers?project=PLAT&${asAdmin}`, "Trackers"],
  [`/decisions?${asAdmin}`, "Decisions"],
  [`/decisions/D-00041-PLAT?${asAdmin}`, "D-00041-PLAT"],
  [`/projects?${asAdmin}`, "Projects", "Projects"],
  [
    `/projects?initiative=${initiative}&${asAdmin}`,
    "Platform launch",
    "Projects",
  ],
  [`/projects/PLAT?${asAdmin}`, "Platform API"],
  [`/projects/PLAT/settings?${asAdmin}`, "Project settings"],
  [
    `/projects/PLAT/documents/${document}?${asAdmin}`,
    "Platform API architecture",
  ],
  [`/documents?project=PLAT&${asAdmin}`, "Documents"],
  [`/documents/PLAT-DOC-4?${asAdmin}`, "PLAT-DOC-4"],
  [
    `/documents/${principles}?revision=${"x".repeat(120)}&${asAdmin}`,
    "Launch principles",
  ],
  [`/project-evidence?project=PLAT&${asAdmin}`, "Project evidence"],
  [`/admin/people?${asAdmin}`, "People", "People table"],
  [
    `/admin/access?api=organisation&${asAdmin}`,
    "Initiatives and access",
    "Members of Mobile client",
  ],
  [`/admin/fleet-access?${asAdmin}`, "Fleet access", "Current fleet grants"],
  [`/admin/fleet-activity?${asAdmin}`, "Fleet activity"],
  [`/admin/document-types?${asAdmin}`, "Organisation"],
];

/** A page that is too wide also widens a phone's layout. */
async function expectPageWidth(page: Page, expected: number) {
  await expect
    .poll(async () => page.locator("html").evaluate((root) => root.scrollWidth))
    .toBe(expected);
}

/** A title or a name is not cut short. */
async function expectWholeText(text: Locator) {
  await expect
    .poll(async () =>
      text.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBe(0);
}

/** No table is too wide for its region, so that nobody scrolls it sideways. */
async function expectNoSidewaysTables(page: Page) {
  await expect
    .poll(async () =>
      page
        .getByRole("main")
        .locator("section:has(> table)")
        .evaluateAll((regions) =>
          regions
            .filter((region) => region.scrollWidth > region.clientWidth)
            .map((region) => region.getAttribute("aria-label")),
        ),
    )
    .toStrictEqual([]);
}

/**
 * Every row has a cell for each column, stacked or not: screen readers match
 * a cell to its heading by position, so a hidden cell shifts the rest.
 */
async function expectEveryColumn(table: Locator) {
  await expect(table).toBeVisible();

  const columns = await table.getByRole("columnheader").count();

  const rows = await table
    .getByRole("row")
    .filter({ has: table.page().getByRole("cell") })
    .all();

  expect(columns).toBeGreaterThan(0);
  expect(rows).not.toHaveLength(0);
  await Promise.all(
    rows.map(async (row) => expect(row.getByRole("cell")).toHaveCount(columns)),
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

/** The account menu opens on the screen, with Sign out and the theme in reach. */
async function expectAccountMenuInReach(page: Page) {
  await page.getByRole("button", { name: /^Account:/u }).click();
  await expect(page.getByRole("group", { name: "Account" })).toBeInViewport({
    ratio: 1,
  });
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

  for (const [path, title, table] of pages) {
    test(`${path.replace(/[?&](?:as|latency)=.*$/u, "")} fits the screen`, async ({
      page,
    }) => {
      await open(page, path, title);
      await expect(page.getByRole("status", { name: /^Loading/u })).toHaveCount(
        0,
      );

      if (table !== undefined) {
        await expectEveryColumn(page.getByRole("region", { name: table }));
      }

      await expectPageWidth(page, width);
      await expectNoSidewaysTables(page);
      await expectNoZoomingFields(page);
      await expectAccountMenuInReach(page);
    });
  }

  test("a long action leaves the account menu and the title in place", async ({
    page,
  }) => {
    // Twice the notifications, for a count of two digits.
    await page.addInitScript(
      `import("/src/mocks/fixtures/notifications.ts").then(({ notificationSeeds: seeds }) => {
        seeds.push(...seeds.map((seed) => ({ ...seed, id: seed.id.replace(/^./u, "f") })));
      })`,
    );

    const heading = await open(
      page,
      "/inbox?important=true&as=contributor&latency=0",
      "Inbox",
    );

    await expect(
      page.getByRole("button", { name: /^Mark matching as read \(\d\d\)$/u }),
    ).toBeVisible();
    await expectAccountMenuInReach(page);
    await expectPageWidth(page, width);
    await expectWholeText(heading);
  });

  for (const [path, title, section] of [
    [`/issues/PLAT-31?${asAdmin}`, "PLAT-31", "#issue-evidence"],
    [
      `/projects?initiative=${initiative}&${asAdmin}`,
      "Platform launch",
      "#initiative-settings",
    ],
  ] as const) {
    test(`a link to ${section} stops clear of the top bar`, async ({
      page,
    }) => {
      // A long description puts the settings below the fold, where the
      // evidence is already, so that only the link can bring them into view.
      await page.addInitScript(
        `import("/src/mocks/handlers/admin.ts").then(({ applyMockInitiativeEdit }) => {
          applyMockInitiativeEdit("${initiative}", {
            description: "One of many lines.\\n".repeat(60),
          });
        })`,
      );
      await open(page, `${path}${section}`, title);

      await expectBelowTopBar(page.locator(section));
      // The link moved the page by more than a screen.
      await expect(
        page.evaluate<number>("scrollY - innerHeight"),
      ).resolves.toBeGreaterThan(0);
    });
  }

  for (const [path, title] of [
    [`/projects?${asAdmin}`, "Projects"],
    [`/projects/PLAT?${asAdmin}`, "Platform API"],
    [`/projects/PLAT/settings?${asAdmin}`, "Project settings"],
    [`/admin/people?${asAdmin}`, "People"],
    [`/projects?initiative=${initiative}&${asAdmin}`, "Platform launch"],
  ] as const) {
    test(`the actions leave room for the title “${title}”, either way up`, async ({
      page,
    }) => {
      const heading = await open(page, path, title);

      await expectWholeText(heading);

      // Sideways, the menu stays open beside the page.
      await page.setViewportSize(sideways);
      await expect(
        page.getByRole("button", { name: "Collapse menu" }),
      ).toBeVisible();
      await expectWholeText(heading);
      await expectPageWidth(page, sideways.width);
      await expectNoSidewaysTables(page);
    });
  }

  for (const [path, title] of [
    [`/admin/fleet-access?${asAdmin}`, "Fleet access"],
    [`/admin/fleet-activity?${asAdmin}`, "Fleet activity"],
  ] as const) {
    test(`${title} fits the screen with a long fleet name`, async ({
      page,
    }) => {
      await open(page, path, title);

      const select = page.getByRole("combobox", { name: "Fleet", exact: true });

      await select.locator("option:checked").evaluate((option) => {
        option.textContent =
          "Fleet for the shared services of every region".padEnd(64, "x");
      });
      await expect(select).toHaveText(/x{10}/u);
      await expectPageWidth(page, width);
    });
  }
});

test("Tab moves through a wrapped top bar in the order it shows", async ({
  page,
}) => {
  await page.setViewportSize({ width, height: 700 });
  await open(page, "/projects?as=contributor&latency=0", "Projects");

  const bar = page.getByRole("banner");

  await expect(
    bar.getByRole("button", { name: "Archived projects" }),
  ).toBeVisible();
  await bar.getByRole("button", { name: "Open menu" }).focus();

  for (const name of [
    "Search workspace",
    /^Account:/u,
    "Document types",
    "Archived projects",
  ]) {
    await page.keyboard.press("Tab");
    await expect(bar.getByRole("button", { name })).toBeFocused();
  }

  // And back up from the second row to the first.
  for (const name of ["Document types", /^Account:/u]) {
    await page.keyboard.press("Shift+Tab");
    await expect(bar.getByRole("button", { name })).toBeFocused();
  }
});

/** Gives a table's region this much room inside its border. */
async function setRoom(region: Locator, room: number) {
  await region.evaluate((element, wanted) => {
    const border = element.offsetWidth - element.clientWidth;

    element.style.width = `${wanted + border}px`;
  }, room);
  await expect
    .poll(async () => region.evaluate((element) => element.clientWidth))
    .toBe(room);
}

/** The room in which the projects table still shows its columns. */
const projectsRoom = 1024;

test.describe("where a table starts to stack", () => {
  test.use({ viewport: { width: 1600, height: 800 } });

  for (const [path, title, table, room] of [
    [`/projects?${asAdmin}`, "Projects", "Projects", projectsRoom],
    [`/admin/people?${asAdmin}`, "People", "People table", 720],
    [
      `/admin/fleet-access?${asAdmin}`,
      "Fleet access",
      "Current fleet grants",
      560,
    ],
  ] as const) {
    test(`${title} fits with just enough room and with just too little`, async ({
      page,
    }) => {
      await open(page, path, title);

      const region = page.getByRole("region", { name: table });
      const headings = region.locator("thead");

      await setRoom(region, room);
      await expect(headings).toHaveCSS("position", "static");
      await expectNoSidewaysTables(page);
      await expectEveryColumn(region);

      // Stacked, the headings are for screen readers only.
      await setRoom(region, room - 1);
      await expect(headings).toHaveCSS("position", "absolute");
      await expectNoSidewaysTables(page);
      await expectEveryColumn(region);
    });
  }

  test("long names wrap in the projects table, however little room it has", async ({
    page,
  }) => {
    const project = "customer_notification_delivery_service";
    const lead = "Alexandria Papadopoulos-Montgomery";

    await page.addInitScript(
      `import("/src/mocks/handlers/project-store.ts").then(({ projects, saveProject }) => {
        for (const project of projects)
          saveProject(project, {
            name: "${project}", status: "completed", health: null,
            leadName: "${lead}", leadAvailable: false,
            startDate: "2026-09-28", targetDate: "2027-09-30",
          });
      })`,
    );
    await open(page, `/projects?${asAdmin}`, "Projects");

    const region = page.getByRole("region", { name: "Projects" });
    const name = region.getByText(lead).first();

    await expect(region.getByText(project).first()).toBeVisible();
    await expect(region.getByRole("progressbar").first()).toBeVisible();

    // The columns at their narrowest, the widest stack, and a small phone.
    for (const room of [projectsRoom, projectsRoom - 1, 280]) {
      await setRoom(region, room);
      await expectNoSidewaysTables(page);
      await expectWholeText(name);
    }
  });
});
