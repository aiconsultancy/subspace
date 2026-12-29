import { expect, test } from "@playwright/test";

import { expectBelowTopBar, expectNoViolations } from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";

const tabs = (page: Page) =>
  page
    .getByRole("navigation", { name: "Platform API pages" })
    .getByRole("link");

for (const theme of ["dark", "light"] as const) {
  test(`a project's tabs work by keyboard in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto(`/projects/PLAT?${asAdmin}`);
    await expect(page.getByRole("region", { name: "Trackers" })).toBeVisible({
      timeout: 15_000,
    });
    await expectNoViolations(page);

    await tabs(page).filter({ hasText: "Issues" }).focus();
    await page.keyboard.press("Tab");
    await expect(tabs(page).filter({ hasText: "Decisions" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/\/projects\/PLAT\/decisions$/u);
    await expect(
      tabs(page).and(page.locator("[aria-current=page]")),
    ).toHaveText("Decisions");
    await expectNoViolations(page);
  });
}

for (const [name, viewport] of [
  ["a narrow phone", { width: 320, height: 700 }],
  ["a phone turned sideways", { width: 667, height: 375 }],
] as const) {
  test(`every tab is on screen on ${name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto(`/projects/PLAT/settings?${asAdmin}`);
    await expect(tabs(page)).toHaveCount(6, { timeout: 15_000 });

    for (const tab of await tabs(page).all())
      await expect(tab).toBeInViewport({ ratio: 1 });
  });
}

/** Where an element is drawn, by its edges. */
async function edges(locator: Locator) {
  return locator.evaluate((element) => {
    const { left, right, top, bottom, width } = element.getBoundingClientRect();

    return { left, right, top, bottom, width };
  });
}

/** Logs a proposal in the page that is open, so that it stays until a reload. */
async function propose(page: Page, title: string) {
  await page.getByRole("button", { name: "Log a decision" }).click();

  const dialog = page.getByRole("dialog", { name: "Log a decision" });

  await dialog.getByRole("radio", { name: "Proposed" }).check();
  await dialog.getByLabel("Title").fill(title);
  await dialog
    .getByLabel("Decision", { exact: true })
    .fill("As the title says.");
  await dialog.getByLabel("Link or reference").fill("Planning call");
  await dialog.getByRole("button", { name: "Log decision" }).click();
  await expect(dialog).toBeHidden();
}

test("a decision's title has the room it needs in the log and on the overview", async ({
  page,
}) => {
  const word = "connectionpool".repeat(6);
  const row = page.getByRole("listitem").filter({ hasText: word });
  const title = row.getByText(word);
  const status = row.getByText("Proposed", { exact: true });

  await page.goto(`/decisions?project=PLAT&${asAdmin}`);
  await propose(page, `Rename ${word}`);
  await page.getByRole("link", { name: "PLAT · Platform API" }).click();

  for (const name of ["Overview", "Decisions"]) {
    const tab = tabs(page).filter({ hasText: name });

    await tab.click();
    // The same row is on both pages, so wait for the one asked for.
    await expect(tab).toHaveAttribute("aria-current", "page");

    for (const width of [320, 667, 981, 1024]) {
      await page.setViewportSize({ width, height: 700 });

      const [list, text, pill] = await Promise.all([
        edges(row),
        edges(title),
        edges(status),
      ]);

      const where = `${name} at ${width} px`;

      // The long word breaks inside the row, clear of the status.
      expect(text.right, where).toBeLessThan(list.right);
      expect(
        text.right <= pill.left || text.top >= pill.bottom,
        where,
      ).toBeTruthy();
      expect(text.width, where).toBeGreaterThan(list.width * 0.6);
    }
  }
});

test("a settings link stops its section below the top bar on a narrow phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(`/projects/PLAT/settings?${asAdmin}`);
  await page
    .getByRole("navigation", { name: "Project settings sections" })
    .getByRole("link", { name: "Planning" })
    .click({ timeout: 15_000 });

  await expectBelowTopBar(page.locator("#planning"));
});

test("the sidebar keeps the header, project picker and list edges steady on a wide screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.goto(`/documents?project=PLAT&${asAdmin}`);
  const picker = page.getByRole("combobox", { name: "Project" });
  const rail = page.getByRole("navigation", { name: "Main menu" });
  const header = page.getByRole("banner");
  await expect(picker).toHaveValue("PLAT");
  await expect(tabs(page)).toHaveCount(0);
  const documents = await edges(picker);
  const bar = await edges(header);
  expect(documents.left - bar.left).toBeLessThan(32);

  const search = await edges(
    page.getByRole("searchbox", { name: "Search documents" }),
  );

  expect(bar.right - search.right).toBeLessThan(32);

  await rail.getByRole("link", { name: "Project evidence" }).click();
  await expect(
    header.getByRole("heading", { name: "Project evidence" }),
  ).toBeVisible();
  await expect(picker).toBeVisible();
  await expect(tabs(page)).toHaveCount(0);
  expect(await edges(header)).toEqual(bar);
  expect(await edges(picker)).toMatchObject({
    left: documents.left,
    top: documents.top,
  });
});

test("project filters and the current tab survive refresh and Back", async ({
  page,
}) => {
  await page.goto(`/projects/PLAT/documents?project=MOB&${asAdmin}`);
  const header = page.getByRole("banner");
  const rail = page.getByRole("navigation", { name: "Main menu" });
  const source = page.getByRole("button", { name: "Issue documents" });
  const projects = rail.getByRole("link", { name: "Projects", exact: true });

  await expect(header).toContainText("PLAT · Platform API");
  await expect(projects).toHaveAttribute("aria-current", "page");
  await source.click();
  await expect(page).toHaveURL(/\/projects\/PLAT\/documents\?tab=issue$/u);
  await page.reload();
  await expect(source).toHaveAttribute("aria-pressed", "true");
  await tabs(page).filter({ hasText: "Evidence" }).click();
  await expect(page).toHaveURL(/\/projects\/PLAT\/evidence$/u);
  const done = page.getByRole("button", { name: "Done", exact: true });
  await done.click();
  await expect(page).toHaveURL(/\/projects\/PLAT\/evidence\?state=completed$/u);
  await expect(header).toContainText("PLAT · Platform API");
  await page.goBack();
  await expect(done).toHaveAttribute("aria-pressed", "false");
  await page.goBack();
  await expect(source).toHaveAttribute("aria-pressed", "true");
  await expect(projects).toHaveAttribute("aria-current", "page");
  await expect(tabs(page).filter({ hasText: "Documents" })).toHaveAttribute(
    "aria-current",
    "page",
  );
});

test("a decision links back to the filtered project log after refresh and in a new tab", async ({
  page,
  context,
}) => {
  const log = "/projects/PLAT/decisions?status=all&maker=agent&q=rotate";
  await page.goto(`${log}&${asAdmin}`);
  const decision = page.getByRole("link", { name: /^D-00042-PLAT: /u });
  const href = await decision.getAttribute("href");

  if (href === null) throw new Error("The decision link has no address.");

  const returnLink = (tab: Page) =>
    tab
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Decisions" });

  await decision.click();
  await expect(returnLink(page)).toHaveAttribute("href", log);
  await page.reload();
  await returnLink(page).click();
  await expect(
    page.getByRole("searchbox", { name: "Search decisions" }),
  ).toHaveValue("rotate");
  await expect(page).toHaveURL(log);

  const newTab = await context.newPage();
  const address = new URL(href, page.url());
  address.searchParams.set("as", "admin");
  address.searchParams.set("latency", "0");
  await newTab.goto(address.href);
  await returnLink(newTab).click();
  await expect(newTab).toHaveURL(log);
});

const issueBreadcrumb = (page: Page) =>
  page.getByRole("navigation", { name: "Breadcrumb" });

for (const layout of ["list", "board"]) {
  test(`linked issues retain the project ${layout} filters through reload`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.issues.layout", stored);
    }, layout);
    await page.goto(`/projects/plat/issues?q=live&${asAdmin}`);

    const issue = page
      .getByRole("link", { name: /Live updates for the web app/u })
      .first();

    await issue.click();
    await page
      .getByRole("link", { name: /Stream issue changes to the web app/u })
      .click();
    await expect(
      page.getByRole("heading", { name: "PLAT-31", exact: true }),
    ).toBeVisible();
    await page.reload();

    const back = issueBreadcrumb(page).getByRole("link", {
      name: "Issues",
      exact: true,
    });

    const projectReturn = `/projects/PLAT/issues?q=live&layout=${layout}`;

    await expect(back).toHaveAttribute("href", projectReturn);
    await issueBreadcrumb(page).getByRole("link", { name: "PLAT-1" }).click();
    await expect(
      page.getByRole("heading", { name: "PLAT-1", exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(back).toHaveAttribute("href", projectReturn);
    await back.click();
    await expect(issue).toBeVisible();
    await expect(page).toHaveURL(projectReturn);
  });
}

test("issue references carry only the project return filters", async ({
  page,
}) => {
  await page.goto(
    `/issues/PLAT-31?project=plat&q=live&layout=board&${asAdmin}`,
  );

  const reference = page
    .getByRole("region", { name: "Description" })
    .getByRole("link", { name: "PLAT-12", exact: true });

  await expect(reference).toHaveAttribute(
    "href",
    "/issues/PLAT-12?project=PLAT&q=live&layout=board",
  );
  await reference.click();
  await page.reload();
  await expect(
    issueBreadcrumb(page).getByRole("link", { name: "Issues", exact: true }),
  ).toHaveAttribute("href", "/projects/PLAT/issues?q=live&layout=board");
});

test("a new issue carries the project view it was created from", async ({
  page,
}) => {
  await page.goto(`/projects/PLAT/issues?q=live&${asAdmin}`);
  await page.getByRole("button", { name: "New issue", exact: true }).click();
  const drawer = page.getByRole("dialog", { name: "New issue" });

  await drawer
    .getByRole("textbox", { name: "Title" })
    .fill("Show who is typing");
  await drawer
    .getByRole("textbox", { name: "Summary" })
    .fill("Show when a reply is coming.");
  await drawer.getByRole("button", { name: "Create issue" }).click();

  await expect(page).toHaveURL(
    /\/issues\/PLAT-\d+\?project=PLAT&q=live&layout=list$/u,
  );
  await expect(
    issueBreadcrumb(page).getByRole("link", { name: "Issues", exact: true }),
  ).toHaveAttribute("href", "/projects/PLAT/issues?q=live&layout=list");
});

test("Workspace Search opens an issue with the project board's return filters", async ({
  page,
}) => {
  await page.goto(`/projects/PLAT/issues?layout=board&q=live&${asAdmin}`);
  const trigger = page.getByRole("button", { name: "Search workspace" });

  await trigger.focus();
  await page.keyboard.press("Control+k");

  const dialog = page.getByRole("dialog", { name: "Global search" });
  const input = dialog.getByRole("combobox", { name: /Search issues/u });

  await input.fill("plat-31");
  await expect(
    dialog.getByRole("option", {
      name: /Stream issue changes to the web app/u,
      selected: true,
    }),
  ).toBeVisible();
  await input.press("Enter");
  await expect(page).toHaveURL(
    /\/issues\/PLAT-31\?project=PLAT&q=live&layout=board$/u,
  );
  await page.reload();
  await expect(
    issueBreadcrumb(page).getByRole("link", { name: "Issues", exact: true }),
  ).toHaveAttribute("href", "/projects/PLAT/issues?q=live&layout=board");
});

test("Workspace Search creation retains the project Issues view", async ({
  page,
}) => {
  await page.addInitScript(() => {
    globalThis.localStorage.setItem("subspace.issues.layout", "board");
  });
  await page.goto(`/projects/plat/issues?q=live&${asAdmin}`);
  await page.getByRole("button", { name: "Search workspace" }).click();
  await page.getByRole("combobox", { name: /Search issues/u }).fill("new");
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: "New issue" });

  await drawer
    .getByRole("textbox", { name: "Title" })
    .fill("Show who is typing");
  await drawer
    .getByRole("textbox", { name: "Summary" })
    .fill("Show when a reply is coming.");
  await drawer.getByRole("button", { name: "Create issue" }).click();
  await expect(page).toHaveURL(
    /\/issues\/PLAT-\d+\?project=PLAT&q=live&layout=board$/u,
  );
});

test("an open decision on the overview returns to the project log", async ({
  page,
}) => {
  await page.goto(`/projects/PLAT?${asAdmin}`);
  await page
    .getByRole("region", { name: /Open decisions/u })
    .getByRole("link", { name: /^D-00042-PLAT:/u })
    .click();
  await page.reload();
  await expect(
    issueBreadcrumb(page).getByRole("link", { name: "Decisions", exact: true }),
  ).toHaveAttribute("href", "/projects/PLAT/decisions");
});

test("a reference between decisions preserves the project log on reload", async ({
  page,
}) => {
  await page.goto(`/projects/WEB/decisions?status=accepted&${asAdmin}`);
  await page.getByRole("link", { name: /^D-00022-WEB: /u }).click();
  await page
    .getByRole("link", { name: /D-00019-WEB/u })
    .first()
    .click();
  await expect(page).toHaveURL(/\/decisions\/D-00019-WEB/u);
  await page.reload();
  await expect(
    page
      .getByRole("navigation", { name: "Breadcrumb" })
      .getByRole("link", { name: "Decisions" }),
  ).toHaveAttribute("href", "/projects/WEB/decisions?status=accepted");
});
