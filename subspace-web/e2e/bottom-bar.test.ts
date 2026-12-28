import { expect, test } from "@playwright/test";

import { expectNoViolations, expectTheme } from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "as=admin&latency=0";
const myIssues = `/issues/mine?${asAdmin}`;

/** What an iPhone keeps clear for its status bar, its home indicator, and its camera sideways. */
const upright = { top: 47, right: 0, bottom: 34, left: 0 };
const turned = { top: 0, right: 59, bottom: 21, left: 59 };

function bottomBar(page: Page) {
  return page.getByRole("navigation", {
    name: "Shortcuts",
    includeHidden: true,
  });
}

/** Opens a page in the shell; the first load can be slow. */
async function open(page: Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("banner")).toBeVisible({ timeout: 15_000 });
}

function searchButton(page: Page) {
  return page.getByRole("button", { name: "Search workspace" });
}

async function edges(control: Locator) {
  const box = await control.boundingBox();

  if (box === null) throw new Error("The control is not on the screen.");

  return {
    ...box,
    right: box.x + box.width,
    bottom: box.y + box.height,
  };
}

async function setInsets(page: Page, insets: typeof upright) {
  const session = await page.context().newCDPSession(page);

  await session.send("Emulation.setSafeAreaInsetsOverride", { insets });
}

/**
 * Opens a keyboard so high, or closes it with 0, as phones do: over the page.
 * What can be seen gets shorter, and the page's own viewport does not.
 */
async function setKeyboard(page: Page, height: number) {
  await page.locator("body").evaluate((body, covered) => {
    const view = body.ownerDocument.defaultView;
    const seen = view?.visualViewport;

    if (!seen) throw new Error("The browser has no visual viewport.");

    Object.defineProperty(seen, "height", {
      configurable: true,
      get: () => (view.innerHeight - covered) / seen.scale,
    });
    seen.dispatchEvent(new Event("resize"));
  }, height);
}

/** How much of the page's height can be seen. */
async function seenHeight(page: Page) {
  return page
    .locator("body")
    .evaluate((body) => body.ownerDocument.defaultView?.visualViewport?.height);
}

/** Opens the first file on an issue, and gives the viewer. */
async function openFile(page: Page) {
  await open(page, `/issues/PLAT-31?${asAdmin}`);
  await page
    .getByRole("list", { name: "Attachments" })
    .getByRole("button")
    .first()
    .tap();

  const viewer = page.getByRole("dialog");

  await expect(viewer).toBeVisible();

  return viewer;
}

async function scrollToEnd(page: Page) {
  await page.locator("html").evaluate((root) => {
    root.scrollTo(0, root.scrollHeight);
  });
}

for (const [name, viewport] of [
  ["the narrowest phone", { width: 320, height: 700 }],
  ["a small phone turned sideways", { width: 568, height: 320 }],
  ["a small, low window", { width: 320, height: 460 }],
] as const) {
  test.describe(`the bottom bar on ${name}`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    test("has five entries that are easy to tap and to read", async ({
      page,
    }) => {
      await open(page, myIssues);

      const entries = bottomBar(page).getByRole("listitem");

      await expect(entries).toHaveText([
        "My issues",
        /^Inbox\d+\sunread$/u,
        /^Decisions\d+\swaiting for you$/u,
        "Search",
        "Menu",
      ]);
      await expect(
        bottomBar(page).getByRole("link", { name: "My issues" }),
      ).toHaveAttribute("aria-current", "page");

      await expect(
        bottomBar(page).getByRole("link", {
          name: /^Decisions \d+ waiting for you$/u,
        }),
      ).toBeVisible();

      const controls = await bottomBar(page)
        .getByRole("link")
        .or(bottomBar(page).getByRole("button"))
        .all();

      expect(controls).toHaveLength(5);

      for (const control of await Promise.all(controls.map(edges))) {
        expect(control.height).toBeGreaterThanOrEqual(44);
        expect(control.width).toBeGreaterThanOrEqual(44);
      }

      for (const label of [
        "My issues",
        "Inbox",
        "Decisions",
        "Search",
        "Menu",
      ]) {
        const text = bottomBar(page).getByText(label, { exact: true });

        await expect(text).toHaveCSS("font-size", "12px");
        await expect
          .poll(async () =>
            text.evaluate(
              (element) => element.scrollWidth - element.clientWidth,
            ),
          )
          .toBe(0);
      }
    });

    test("keeps its labels whole in a browser set to larger text", async ({
      page,
    }) => {
      await open(page, myIssues);

      const label = bottomBar(page).getByText("Decisions", { exact: true });
      const before = await edges(label);

      await page.locator("html").evaluate((root) => {
        root.style.setProperty("-webkit-text-size-adjust", "200%");
      });

      // The page's text did grow.
      await expect(page.locator("html")).toHaveCSS("text-size-adjust", "200%");
      expect((await edges(label)).width).toBe(before.width);
    });

    test("leaves the page most of the screen", async ({ page }) => {
      await open(page, myIssues);

      const bar = await edges(bottomBar(page));

      await scrollToEnd(page);

      const { height } = await edges(page.getByRole("banner"));

      expect(bar.y - height).toBeGreaterThan(viewport.height * 0.7);
      expect(bar.bottom).toBe(viewport.height);
    });
  });
}

test.describe("the bottom bar", () => {
  test.use({
    viewport: { width: 375, height: 700 },
    isMobile: true,
    hasTouch: true,
  });

  for (const theme of ["dark", "light"] as const) {
    test(`has no accessibility violations in the ${theme} theme`, async ({
      page,
    }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
      await open(page, myIssues);
      await expect(bottomBar(page).getByText("waiting for you")).toBeAttached();
      await expectTheme(page, theme);

      await expectNoViolations(page);
    });
  }

  test("replaces the menu and search buttons in the top bar", async ({
    page,
  }) => {
    await open(page, myIssues);
    await expect(searchButton(page)).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Open menu" })).toHaveCount(
      1,
    );
    await expect(
      page.getByRole("banner").getByRole("button", { name: /menu|search/iu }),
    ).toHaveCount(0);
  });

  test("opens search and the menu, and has focus back without moving the page", async ({
    page,
  }) => {
    await open(page, `/decisions?${asAdmin}`);
    await expect(
      page.getByRole("link", { name: /^D-/u }).first(),
    ).toBeVisible();

    const scrolled = async () =>
      page.locator("html").evaluate((root) => root.scrollTop);

    await searchButton(page).tap();
    await expect(
      page.getByRole("dialog", { name: "Global search" }),
    ).toBeVisible();
    // The on-screen keyboard opens for search's own field.
    await setKeyboard(page, 300);
    await page.keyboard.press("Escape");
    await expect(searchButton(page)).toBeFocused();
    await setKeyboard(page, 0);
    await expect.poll(scrolled).toBe(0);

    const menu = page.getByRole("button", { name: "Open menu" });

    await menu.tap();
    await expect(
      page.getByRole("button", { name: "Close menu" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
    await expect.poll(scrolled).toBe(0);
  });

  test("goes to a page and marks it", async ({ page }) => {
    await open(page, myIssues);

    const decisions = bottomBar(page).getByRole("link", {
      name: /^Decisions/u,
    });

    await expect(decisions).not.toHaveAttribute("aria-current");
    await decisions.tap();

    await expect(page).toHaveURL(/\/decisions$/u);
    await expect(page.getByRole("main")).toBeFocused();
    await expect(decisions).toHaveAttribute("aria-current", "page");
  });

  test("gives focus to the page when the bar that opened search has gone", async ({
    page,
  }) => {
    await open(page, myIssues);
    await searchButton(page).tap();
    await expect(
      page.getByRole("dialog", { name: "Global search" }),
    ).toBeVisible();

    await page.setViewportSize({ width: 852, height: 393 });
    await expect(bottomBar(page)).toHaveCount(0);
    await page.keyboard.press("Escape");

    await expect(page.getByRole("main")).toBeFocused();
    // The page stays where it was.
    expect(await page.locator("html").evaluate((root) => root.scrollTop)).toBe(
      0,
    );
  });

  test("comes before the page by keyboard, as the menu does on a wide screen", async ({
    page,
  }) => {
    await open(page, myIssues);

    const controls = bottomBar(page)
      .getByRole("link")
      .or(bottomBar(page).getByRole("button"));

    await expect(controls).toHaveCount(5);
    await page.keyboard.press("Tab");
    await expect(
      page.getByRole("link", { name: "Skip to content" }),
    ).toBeFocused();

    for (const control of await controls.all()) {
      await page.keyboard.press("Tab");
      await expect(control).toBeFocused();
    }

    await page.keyboard.press("Tab");
    await expect(page.getByRole("banner").locator(":focus")).toHaveCount(1);
  });

  test("never hides what has focus", async ({ page }) => {
    await open(page, `/issues?project=PLAT&${asAdmin}`);
    await expect(
      page.getByRole("link", { name: /PLAT-\d/u }).first(),
    ).toBeVisible();

    const { y: top } = await edges(bottomBar(page));

    await page.getByRole("main").focus();

    const focused = page.getByRole("main").locator(":focus");

    // Browsers scroll to whole pixels, so a part of one may be covered.
    for (let stops = 0; stops < 30; stops += 1) {
      await page.keyboard.press("Tab");
      expect((await edges(focused)).bottom).toBeLessThan(top + 1);
    }
  });

  test("makes way for the on-screen keyboard while someone types", async ({
    page,
  }) => {
    const field = page.getByRole("searchbox", { name: "Search issues" });

    await open(page, myIssues);
    await expect(bottomBar(page)).toBeVisible();

    await field.tap();
    await setKeyboard(page, 300);
    await expect(bottomBar(page)).toBeHidden();

    // Turned with the keyboard still open.
    await page.setViewportSize({ width: 640, height: 375 });
    await setKeyboard(page, 200);
    await expect(bottomBar(page)).toBeHidden();
    await page.setViewportSize({ width: 375, height: 700 });
    await setKeyboard(page, 300);
    await expect(bottomBar(page)).toBeHidden();

    // Android puts the keyboard away and leaves the field focused.
    await setKeyboard(page, 0);
    await expect(bottomBar(page)).toBeInViewport({ ratio: 1 });
    await expect(field).toBeFocused();
  });

  test("lets the tap that ends the typing reach the page", async ({ page }) => {
    await open(page, myIssues);
    await page.getByRole("searchbox", { name: "Search issues" }).tap();
    await setKeyboard(page, 300);
    await expect(bottomBar(page)).toBeHidden();

    const away = await bottomBar(page).evaluate(async (bar) => {
      const start = performance.now();
      const field = bar.ownerDocument.activeElement;

      if (field && "blur" in field && typeof field.blur === "function")
        field.blur();

      await Promise.resolve();
      await Promise.all(
        bar
          .getAnimations()
          .map(
            async (transition: { readonly finished: Promise<unknown> }) =>
              transition.finished,
          ),
      );

      return performance.now() - start;
    });

    expect(away).toBeGreaterThan(250);
  });

  test("stays while someone types in a window made smaller, or zoomed in", async ({
    page,
  }) => {
    await open(page, myIssues);
    await page.getByRole("searchbox", { name: "Search issues" }).tap();
    await page.setViewportSize({ width: 375, height: 400 });
    await expect.poll(async () => seenHeight(page)).toBe(400);
    await expect(bottomBar(page)).toBeInViewport({ ratio: 1 });

    const session = await page.context().newCDPSession(page);

    await session.send("Emulation.setPageScaleFactor", { pageScaleFactor: 2 });
    await expect.poll(async () => seenHeight(page)).toBe(200);
    await expect(bottomBar(page)).toBeVisible();
  });

  test("leaves the account menu clear", async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 400 });
    await open(page, myIssues);
    await page.getByRole("button", { name: /^Account:/u }).tap();

    const panel = page.getByRole("group", { name: "Account" });

    await expect(panel).toBeVisible();
    await expect
      .poll(async () =>
        panel.evaluate(
          (element) => element.scrollHeight - element.clientHeight,
        ),
      )
      .toBeGreaterThan(0);
    expect((await edges(panel)).bottom).toBeLessThanOrEqual(
      (await edges(bottomBar(page))).y,
    );
  });

  test("stays below notifications", async ({ page }) => {
    await open(page, `/projects/PLAT?${asAdmin}`);
    await page
      .getByRole("button", { name: /^Copy reference/u })
      .first()
      .tap();

    const toast = page
      .getByRole("region", { name: /^Notifications/u })
      .getByRole("listitem");

    await expect(toast).toBeVisible();
    await expect
      .poll(async () => (await edges(toast)).bottom)
      .toBeLessThan((await edges(bottomBar(page))).y);
  });

  test("clears the home indicator, and so does a drawer’s last button", async ({
    page,
  }) => {
    await setInsets(page, upright);
    await open(page, myIssues);

    const bar = await edges(bottomBar(page));
    const menu = await edges(page.getByRole("button", { name: "Open menu" }));

    // Without this, an iPhone keeps the page itself out of that strip.
    await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
      "content",
      /viewport-fit=cover/u,
    );
    expect(bar.bottom).toBe(700);
    expect(menu.bottom).toBeLessThanOrEqual(700 - upright.bottom);
    expect(menu.height).toBeGreaterThanOrEqual(44);

    await page.getByRole("button", { name: "New issue" }).tap();

    const create = page.getByRole("button", { name: "Create issue" });

    await expect(create).toBeInViewport({ ratio: 1 });
    await expect
      .poll(async () => (await edges(create)).bottom)
      .toBeLessThanOrEqual(700 - upright.bottom);
  });
});

test.describe("a phone with a notch", () => {
  test.use({
    viewport: { width: 375, height: 700 },
    isMobile: true,
    hasTouch: true,
  });

  test("keeps the top bar, the menu and a file’s buttons below it", async ({
    page,
  }) => {
    await setInsets(page, upright);

    const viewer = await openFile(page);

    expect((await edges(viewer)).y).toBe(0);
    await expect
      .poll(
        async () =>
          (await edges(viewer.getByRole("button", { name: "Close" }))).y,
      )
      .toBeGreaterThanOrEqual(upright.top);
    await page.keyboard.press("Escape");

    expect(
      (await edges(page.getByRole("banner").getByRole("heading"))).y,
    ).toBeGreaterThanOrEqual(upright.top);

    await page.getByRole("button", { name: "Open menu" }).tap();
    await expect
      .poll(
        async () =>
          (await edges(page.getByRole("button", { name: "Close menu" }))).y,
      )
      .toBeGreaterThanOrEqual(upright.top);
  });

  test("keeps a drawer’s title and Close button below it", async ({ page }) => {
    await setInsets(page, upright);
    await open(page, myIssues);
    await page.getByRole("button", { name: "New issue" }).tap();

    const drawer = page.getByRole("dialog", { name: "New issue" });

    await expect(drawer).toBeVisible();
    expect(
      (await edges(drawer.getByRole("button", { name: "Close" }))).y,
    ).toBeGreaterThanOrEqual(upright.top);
    expect(
      (await edges(drawer.getByRole("heading", { name: "New issue" }))).y,
    ).toBeGreaterThanOrEqual(upright.top);
  });

  test("leaves its room once, with a strip above the top bar too", async ({
    page,
  }) => {
    await setInsets(page, upright);
    await open(page, myIssues);

    const strip = page.getByRole("complementary", { name: "Mock mode" });
    const title = page.getByRole("banner").getByRole("heading");

    await expect(strip).toHaveCSS("padding-top", `${String(upright.top)}px`);
    expect((await edges(title)).y - (await edges(strip)).bottom).toBeLessThan(
      upright.top,
    );

    await scrollToEnd(page);
    await expect
      .poll(async () => (await edges(title)).y)
      .toBeLessThan(upright.top * 2);
    expect((await edges(title)).y).toBeGreaterThanOrEqual(upright.top);
  });
});

test.describe("a phone with a notch, turned sideways", () => {
  const viewport = { width: 844, height: 390 };

  test.use({ viewport, isMobile: true, hasTouch: true });

  test("shows the menu beside the page, with everything clear of the edges", async ({
    page,
  }) => {
    await setInsets(page, turned);
    await open(page, myIssues);

    const rail = page.getByRole("navigation", { name: "Main menu" });

    await expect(rail).toBeVisible();
    await expect(bottomBar(page)).toHaveCount(0);
    expect((await edges(rail)).x).toBe(turned.left);
    expect((await edges(page.getByRole("banner"))).right).toBe(
      viewport.width - turned.right,
    );

    await scrollToEnd(page);
    await expect
      .poll(async () => (await edges(page.getByRole("main"))).bottom)
      .toBeLessThanOrEqual(viewport.height - turned.bottom);

    await page.getByRole("button", { name: "New issue" }).tap();

    const create = page.getByRole("button", { name: "Create issue" });

    await expect
      .poll(async () => (await edges(create)).right)
      .toBeLessThanOrEqual(viewport.width - turned.right);
    expect((await edges(create)).bottom).toBeLessThanOrEqual(
      viewport.height - turned.bottom,
    );
  });

  test("keeps the skip link and a file clear of the notch", async ({
    page,
  }) => {
    await setInsets(page, turned);
    await open(page, myIssues);
    await page.keyboard.press("Tab");

    const skip = page.getByRole("link", { name: "Skip to content" });

    await expect(skip).toBeFocused();
    expect((await edges(skip)).x).toBeGreaterThan(turned.left);

    const file = await edges(await openFile(page));

    expect(file.x).toBeGreaterThanOrEqual(turned.left);
    expect(file.right).toBeLessThanOrEqual(viewport.width - turned.right);
  });

  test("shows one column where the notch leaves no room for two", async ({
    page,
  }) => {
    await setInsets(page, turned);
    await open(page, `/channels?${asAdmin}`);

    const channels = page.getByRole("navigation", { name: "Channels" });

    await channels.getByRole("link", { name: "Comms" }).tap();
    await expect(
      page.getByRole("heading", { name: "Comms", level: 2 }),
    ).toBeVisible();
    await expect(channels).toBeHidden();
    await page.getByRole("link", { name: "Back to channels" }).tap();
    await expect(channels).toBeVisible();

    await page.setViewportSize({ width: 932, height: 430 });
    await open(page, `/admin/access?api=organisation&${asAdmin}`);

    const people = page.getByRole("region", { name: /^Members of/u });

    await expect(people).toBeVisible();
    expect((await edges(people)).x).toBeLessThan(viewport.width / 2);
  });
});

test("a small phone turned sideways has no blank room below Channels", async ({
  page,
}) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await open(page, `/channels?${asAdmin}`);
  await expect(
    page.getByRole("navigation", { name: "Channels" }).getByRole("link").last(),
  ).toBeAttached();

  await expect
    .poll(async () =>
      page
        .locator("html")
        .evaluate((root) => root.scrollHeight - root.clientHeight),
    )
    .toBe(0);
});

test("a wide screen keeps its menu and search buttons, without the bar", async ({
  page,
}) => {
  await open(page, myIssues);

  await expect(
    page.getByRole("banner").getByRole("button", { name: "Collapse menu" }),
  ).toBeVisible();
  await expect(
    page.getByRole("banner").getByRole("button", { name: "Search workspace" }),
  ).toBeVisible();
  await expect(bottomBar(page)).toHaveCount(0);
});

test("a desktop and a tablet have two columns where they had them", async ({
  page,
}) => {
  const people = page.getByRole("region", { name: /^Members of/u });

  await page.setViewportSize({ width: 901, height: 700 });
  await open(page, `/admin/access?api=organisation&${asAdmin}`);
  await expect(people).toBeVisible();
  expect((await edges(people)).x).toBeGreaterThan(500);

  await page.setViewportSize({ width: 900, height: 700 });
  await expect.poll(async () => (await edges(people)).x).toBeLessThan(300);

  await page.setViewportSize({ width: 768, height: 400 });
  await open(page, `/channels?${asAdmin}`);
  await expect(
    page.getByRole("navigation", { name: "Channels" }),
  ).toBeVisible();
  await expect(
    page.getByRole("main").getByRole("heading", { level: 2 }).first(),
  ).toBeVisible();
});
