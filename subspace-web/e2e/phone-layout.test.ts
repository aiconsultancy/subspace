import { expect, test } from "@playwright/test";

import { expectBelowTopBar, expectNoViolations } from "./helpers.ts";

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
const platformApi = "00000000-0000-4000-8000-000000000201";
const payments = "00000000-0000-4000-8000-000000000103";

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
  [`/channels/${fleet}/${channel}?tab=messages&${asAdmin}`, "Channels"],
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

/** The text is not cut short. */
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

/**
 * At its end, the page stops above the bar at the bottom of the screen. Pages
 * scroll by whole pixels and can be a fraction of one taller, hence the 1.
 */
async function expectClearOfBottomBar(page: Page) {
  const bar = page.getByRole("navigation", { name: "Shortcuts" });

  await expect(bar).toBeInViewport({ ratio: 1 });
  await expect
    .poll(async () => {
      await page.locator("html").evaluate((root) => {
        root.scrollTo(0, root.scrollHeight);
      });

      const main = await page.getByRole("main").boundingBox();
      const { y: top } = (await bar.boundingBox()) ?? { y: 0 };

      return main !== null && main.y + main.height < top + 1;
    })
    .toBe(true);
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
      await expectClearOfBottomBar(page);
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

  // Projects is the page with the most actions, and Inbox has the longest one.
  for (const [path, title, actions] of [
    [
      "/projects?as=contributor&latency=0",
      "Projects",
      ["Document types", "Archived projects"],
    ],
    ["/inbox?as=contributor&latency=0", "Inbox", [/^Mark all as read/u]],
    [`/admin/people?${asAdmin}`, "People", ["Export"]],
    [
      `/projects?initiative=${initiative}&${asAdmin}`,
      "Platform launch",
      ["Initiative settings"],
    ],
  ] as const) {
    test(`the actions leave room for the title “${title}”, either way up`, async ({
      page,
    }) => {
      const heading = await open(page, path, title);

      for (const name of actions)
        await expect(
          page.getByRole("banner").getByRole("button", { name }),
        ).toBeVisible();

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

  const long = "x".repeat(120);

  for (const [path, title] of [
    [
      "/projects/PLAT/documents/00000000-0000-4000-8000-000000000902",
      "Release checklist",
    ],
    ["/documents/PLAT-DOC-4", "PLAT-DOC-4"],
  ] as const) {
    test(`${path} fits the screen, whatever revision is asked for`, async ({
      page,
    }) => {
      await open(page, `${path}?revision=${long}&${asAdmin}`, title);
      await expect(
        page.getByRole("heading", { name: `Revision ${long}` }),
      ).toBeVisible();
      await expectPageWidth(page, width);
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
  // The last stop before the top bar, in the bar at the bottom.
  await page.getByRole("button", { name: "Open menu" }).focus();

  for (const name of [/^Account:/u, "Document types", "Archived projects"]) {
    await page.keyboard.press("Tab");
    await expect(bar.getByRole("button", { name })).toBeFocused();
  }

  // And back up from the second row to the first.
  for (const name of ["Document types", /^Account:/u]) {
    await page.keyboard.press("Shift+Tab");
    await expect(bar.getByRole("button", { name })).toBeFocused();
  }
});

/** The text does not wrap. */
async function expectOneLine(text: Locator) {
  await expect
    .poll(async () =>
      text.evaluate((element) => {
        const range = element.ownerDocument.createRange();

        range.selectNodeContents(element);

        return range.getClientRects().length;
      }),
    )
    .toBe(1);
}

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

test.describe("where a table starts to stack", () => {
  test.use({ viewport: { width: 1600, height: 800 } });

  for (const [path, title, table, room] of [
    [`/projects?${asAdmin}`, "Projects", "Projects", 1024],
    [`/admin/people?${asAdmin}`, "People", "People table", 784],
    [
      `/admin/access?api=organisation&${asAdmin}`,
      "Initiatives and access",
      "Members of Mobile client",
      504,
    ],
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

  test("an ordinary username stays on one line beside the other columns", async ({
    page,
  }) => {
    await open(page, `/admin/people?${asAdmin}`, "People");

    const region = page.getByRole("region", { name: "People table" });

    await setRoom(region, 784);
    await expectOneLine(
      region.getByText("jane.adeyemi@example.test", { exact: true }),
    );
  });
});

/** The initials, WM, are wide for an avatar. */
const longName = "Winifred Montgomery-Richardson";

/** Gives every project this name, a long-named lead and its widest values. */
async function lengthenProjects(page: Page, name: string) {
  await page.addInitScript(
    `import("/src/mocks/handlers/project-store.ts").then(({ projects, saveProject }) => {
      for (const project of projects)
        saveProject(project, {
          name: "${name}",
          status: "completed", health: null,
          leadName: "${longName}", leadAvailable: false,
          startDate: "2026-09-28", targetDate: "2027-09-30",
        });
    })`,
  );
}

/**
 * Gives the administration pages long but ordinary names, usernames and
 * initiatives, and has them read again. The short sample data hides a table
 * that is too wide.
 */
async function lengthenNames(page: Page) {
  await expect(page.getByText("Live updates on").first()).toBeAttached();
  await page.evaluate(`Promise.all([
    import("/src/mocks/fixtures/people.ts"),
    import("/src/mocks/handlers/admin.ts"),
    import("/src/mocks/state.ts"),
  ]).then(([{ people, initiativeIds }, { applyMockInitiativeEdit }, { emitLive }]) => {
    Object.assign(people.noor, {
      displayName: "${longName}",
      username: "winifred.montgomery-richardson@example.test",
    });
    Object.assign(people.jonas, {
      displayName: "Bartholomew Featherstone",
      username: "bartholomew.featherstone@example.test",
    });
    Object.assign(people.rui, { displayName: "Alexandrina Papadopoulos" });
    applyMockInitiativeEdit(initiativeIds.platform, { name: "Internationalisation programme" });
    applyMockInitiativeEdit(initiativeIds.payments, { name: "Telecommunications infrastructure" });
    applyMockInitiativeEdit(initiativeIds.mobile, { name: "Customer onboarding and identity" });
    emitLive({ event: "accessChanged", data: {} });
  })`);
}

/** Text a quarter larger, as with a browser's text-only zoom. */
async function enlargeText(page: Page) {
  await page.addStyleTag({
    content:
      "html { font-size: 17.5px !important } * { transition: none !important }",
  });
}

/**
 * From a desktop's room to the narrowest phone's, nothing in the table is too
 * narrow for what it holds: no name runs under the next cell, and no label is
 * cut short. Wide initials may touch the border of their avatar. Steps of 2 px
 * reach the columns at their narrowest, just before each table stacks.
 */
async function expectFitsAnyRoom(region: Locator) {
  const tooNarrow = await region.evaluate((element) => {
    const found: string[] = [];

    const { width: before } = element.style;

    for (let room = 1300; room >= 260; room -= 2) {
      element.style.width = `${room}px`;

      for (const box of [
        element,
        ...element.querySelectorAll("tbody :not([data-avatar])"),
      ])
        // Text only screen readers get is 1 px wide.
        if (box.clientWidth > 1 && box.scrollWidth > box.clientWidth)
          found.push(
            `${room} px: ${box.tagName} ${box.textContent.slice(0, 40)}`,
          );
    }

    element.style.width = before;

    return found;
  });

  expect(tooNarrow).toStrictEqual([]);
}

test.describe("with long names", () => {
  test.use({ viewport: { width: 1600, height: 900 } });

  for (const [path, table] of [
    [`/admin/people?${asAdmin}`, "People table"],
    [
      `/admin/people?project=${platformApi}&as=project-admin&latency=0`,
      "Members of Platform API",
    ],
  ] as const) {
    test(`${table} fits any room`, async ({ page }) => {
      await open(page, path, "People");
      await lengthenNames(page);

      const region = page.getByRole("region", { name: table });

      // People and initiatives are read apart, so either can come first.
      await expect(region.getByText(longName, { exact: true })).toBeVisible();
      await expect(
        region.getByText(/Internationalisation programme/u).first(),
      ).toBeVisible();
      await expectOneLine(region.getByText("WM", { exact: true }));
      await expectFitsAnyRoom(region);
      await setRoom(region, 260);
      await expectNoViolations(page);

      await enlargeText(page);
      await expectFitsAnyRoom(region);
    });
  }

  test("the fleet grants fit any room, also when one is open", async ({
    page,
  }) => {
    await open(page, `/admin/fleet-access?${asAdmin}`, "Fleet access");
    await lengthenNames(page);

    const region = page.getByRole("region", { name: "Current fleet grants" });
    const name = "Alexandrina Papadopoulos";

    await expect(region.getByText(name, { exact: true })).toBeVisible();
    await expectFitsAnyRoom(region);

    await region
      .getByRole("button", { name: `Change the grant for ${name}` })
      .click();
    await expect(
      region.getByRole("region", { name: `Grant for ${name}` }),
    ).toBeVisible();
    await expectFitsAnyRoom(region);

    await enlargeText(page);
    await expectFitsAnyRoom(region);
  });

  test("the projects table fits any room", async ({ page }) => {
    await lengthenProjects(page, "customer_notification_delivery_service");
    await open(page, `/projects?${asAdmin}`, "Projects");

    const region = page.getByRole("region", { name: "Projects" });

    await expect(region.getByText(longName).first()).toBeVisible();
    await expect(region.getByRole("progressbar").first()).toBeVisible();
    await expectFitsAnyRoom(region);

    await enlargeText(page);
    await expectFitsAnyRoom(region);
  });

  test("a project's properties keep the lead's name on a phone", async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 700 });
    await lengthenProjects(page, "Platform API");
    await open(page, `/projects/PLAT?${asAdmin}`, "Platform API");
    await expect(page.getByText(longName).first()).toBeVisible();
    await expectPageWidth(page, width);
  });

  test("an initiative's members fit any room, also when one is being removed", async ({
    page,
  }) => {
    await open(
      page,
      `/admin/access?initiative=${payments}&${asAdmin}`,
      "Initiatives and access",
    );
    await lengthenNames(page);

    const region = page.getByRole("region", {
      name: "Members of Telecommunications infrastructure",
    });

    const name = region.getByText(longName, { exact: true });

    await expect(name).toBeVisible();
    await expectFitsAnyRoom(region);

    await region.getByRole("button", { name: `Remove ${longName}` }).click();
    await expect(region.getByText(`Remove ${longName}?`)).toBeVisible();
    await expectFitsAnyRoom(region);

    // The question leaves the name enough room for its words.
    await setRoom(region, 260);
    await expect
      .poll(async () => name.evaluate((element) => element.clientWidth))
      .toBeGreaterThan(80);
    await expectNoViolations(page);

    await enlargeText(page);
    await expectFitsAnyRoom(region);
  });
});
