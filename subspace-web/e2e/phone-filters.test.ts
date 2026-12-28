import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";
const phone = { width: 393, height: 660 };

/** Each page whose filters fold, with one of them and what its list holds. */
const pages = [
  {
    title: "Decisions",
    path: `/decisions?${asAdmin}`,
    filtered: "&maker=agent&assignedToMe=true",
    count: 2,
    filter: ["combobox", "Project"],
    first: ["list", "Decisions"],
    // The status tabs, the button with the search, and the button for the
    // decisions that wait, which takes 45.5.
    below: 145.5,
  },
  {
    title: "Inbox",
    path: "/inbox?as=contributor&latency=0",
    filtered: "&from=agents&types=issueCommentAdded,issueStateChanged",
    count: 2,
    filter: ["button", /^Everyone/u],
    first: ["list", "Notifications"],
    // The read status with the button, and Select loaded.
    below: 100,
  },
  {
    title: "Project evidence",
    path: `/project-evidence?project=PLAT&${asAdmin}`,
    filtered: "&addedBy=agents",
    count: 1,
    filter: ["combobox", "Added by"],
    first: ["status", "Evidence totals"],
    // The project with its states, and the button with the search.
    below: 100,
  },
  {
    title: "Fleet activity",
    path: `/admin/fleet-activity?${asAdmin}`,
    filtered: "&kind=repository.checkout&repository=example/project",
    count: 2,
    filter: ["combobox", "Event type"],
    first: ["list", "Fleet events"],
    // The fleet with the outcome, each under its label, and the button.
    below: 125,
  },
] as const;

function filters(page: Page) {
  return page.getByRole("main").getByRole("button", { name: /^Filters/u });
}

/** How many pixels a select lacks to show its longest choice in full. */
async function shortfall(select: Locator) {
  return select.evaluate((element) => {
    const { width } = element.getBoundingClientRect();

    element.setAttribute(
      "style",
      "position: fixed; width: max-content; max-width: none",
    );

    const needed = element.getBoundingClientRect().width;

    element.removeAttribute("style");

    return needed - width;
  });
}

test.describe("on a phone", () => {
  test.use({ viewport: phone, isMobile: true, hasTouch: true });

  for (const { title, path, filter, filtered, first, below, count } of pages) {
    const [role, name] = filter;
    const [listRole, listName] = first;

    test(`${title} keeps its filters behind one button`, async ({ page }) => {
      await page.goto(path);

      const list = page.getByRole(listRole, { name: listName });
      const control = page.getByRole(role, { name });

      await expect(list).toBeVisible();
      await expect(filters(page)).toHaveAttribute("aria-expanded", "false");
      await expect(control).toBeHidden();

      // From under the top bar and, on one project, its row of tabs.
      const main = await page.getByRole("main").boundingBox();
      const top = (await list.boundingBox())?.y ?? Number.NaN;

      expect(top - (main?.y ?? 0)).toBeLessThan(below);
      await expectNoViolations(page);

      // The filters follow the button, for the keyboard as on the screen.
      await filters(page).focus();
      await page.keyboard.press("Enter");
      await expect(filters(page)).toHaveAttribute("aria-expanded", "true");
      await expect(control).toBeVisible();
      await expectNoViolations(page);
      await page.keyboard.press("Tab");

      const panel = await filters(page).getAttribute("aria-controls");

      await expect(
        page.locator(`[id="${panel ?? ""}"]`).locator(":focus"),
      ).toBeVisible();
      await filters(page).press("Enter");
      await expect(control).toBeHidden();
    });

    test(`${title} says how many filters are set and clears them`, async ({
      page,
    }) => {
      await page.goto(path + filtered);
      await expect(filters(page)).toHaveText(`Filters${count}`);

      await page.getByRole("button", { name: "Clear all filters" }).click();
      await expect(filters(page)).toHaveText("Filters");
      await expect(filters(page)).toBeFocused();

      const address = new URL(page.url()).searchParams;

      for (const [name, value] of new URLSearchParams(filtered))
        expect(address.get(name)).not.toBe(value);
    });

    test(`${title} shows its filters in the page where there is room`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(path);
      await expect(page.getByRole(role, { name })).toBeVisible();
      await expect(filters(page)).toBeHidden();

      await page.setViewportSize(phone);
      await expect(filters(page)).toBeVisible();
      await expect(page.getByRole(role, { name })).toBeHidden();
    });
  }

  test("an issue list offers Clear beside the button where it is narrow", async ({
    page,
  }) => {
    const clear = page.getByRole("button", { name: "Clear all filters" });

    await page.goto(`/issues?project=PLAT&priority=2&${asAdmin}`);
    await expect(filters(page)).toHaveText("Filters1");
    await expect(clear).toBeVisible();

    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(clear).toBeHidden();
    await expect(filters(page)).toHaveText("Filters1");

    await page.setViewportSize(phone);
    await clear.click();
    await expect(filters(page)).toHaveText("Filters");
    await expect(filters(page)).toBeFocused();
    await expect(page).not.toHaveURL(/priority/u);
  });

  test("Project evidence never cuts the project name short", async ({
    page,
  }) => {
    await page.goto(`/project-evidence?project=PLAT&${asAdmin}`);

    const project = page.getByRole("combobox", { name: "Project" });
    const state = page.getByRole("group", { name: "State" });

    await expect(project).toBeVisible();
    await expect.poll(async () => shortfall(project)).toBeLessThan(1);

    // On the narrowest phone it needs a line of its own.
    await page.setViewportSize({ width: 320, height: 660 });
    await expect.poll(async () => shortfall(project)).toBeLessThan(1);

    const line = await project.boundingBox();

    expect((await state.boundingBox())?.y).toBeGreaterThanOrEqual(
      (line?.y ?? 0) + (line?.height ?? 0),
    );
  });

  test("a phone reaches the rarer decision statuses in the filters", async ({
    page,
  }) => {
    await page.goto(`/decisions?${asAdmin}`);

    const withdrawn = page.getByRole("button", { name: /^Withdrawn/u });

    await expect(
      page.getByRole("button", { name: /^Rejected/u }),
    ).toBeVisible();
    await expect(withdrawn.filter({ visible: true })).toHaveCount(0);
    await filters(page).click();
    await withdrawn.filter({ visible: true }).click();
    await expect(page).toHaveURL(/status=withdrawn/u);

    // Closed again, the page still says which status it shows.
    await filters(page).click();
    await expect(
      page
        .getByRole("group", { name: "Status", exact: true })
        .getByRole("button", { pressed: true }),
    ).toHaveText(/^Withdrawn/u);
  });
});
