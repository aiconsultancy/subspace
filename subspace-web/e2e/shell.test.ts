import { expect, test } from "@playwright/test";

import { expectNoViolations, signOut } from "./helpers.ts";

const asAdmin = "?as=admin&latency=0";

/* The account fails three times: the first load and both retries. */
const accountFails = "&fail=500:/api/v1/me".repeat(3);

/* The live connection fails three times, about seven seconds of retries,
   then works: long enough to see the mark, and well inside the time limit. */
const updatesFail = "&fail=503:/api/v1/updates".repeat(3);

for (const theme of ["dark", "light"] as const) {
  test.describe(`the shell in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await page.goto(`/issues/mine${asAdmin}`);
      await expect(
        page.getByRole("link", { name: /Admin.*awaiting access/u }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations with the account menu open", async ({ page }) => {
      await page.goto(`/projects${asAdmin}`);
      await page.getByRole("button", { name: /^Account:/u }).click();
      await expect(page.getByRole("group", { name: "Account" })).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations on the sign-in page", async ({ page }) => {
      await page.goto("/sign-in?latency=0");
      await expect(
        page.getByRole("button", { name: "Sign in", exact: true }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations on the problem page", async ({ page }) => {
      await page.goto(`/issues/mine${asAdmin}${accountFails}`);
      await expect(
        page.getByRole("heading", { level: 1, name: "Subspace did not open" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations on the waiting page", async ({ page }) => {
      await page.goto(`/awaiting-access?as=waiting&latency=0`);
      await expect(
        page.getByRole("button", { name: "Check again" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("keyboard paths", () => {
  test("the skip link is the first stop and moves to the page", async ({
    page,
  }) => {
    await page.goto(`/issues/mine${asAdmin}`);
    await expect(
      page.getByRole("heading", { level: 1, name: "My issues" }),
    ).toBeVisible();

    await page.keyboard.press("Tab");

    const skip = page.getByRole("link", { name: "Skip to content" });

    await expect(skip).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator("main")).toBeFocused();
  });

  test("the rail is reachable and follows links by keyboard", async ({
    page,
  }) => {
    await page.goto(`/issues/mine${asAdmin}`);

    const rail = page.getByRole("navigation", { name: "Main menu" });

    await rail.getByRole("link", { name: "Decisions" }).focus();
    await page.keyboard.press("Enter");

    await expect(page).toHaveURL(/\/decisions$/u);
    await expect(rail.getByRole("link", { name: "Decisions" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  test("Escape closes the account menu and returns to its button", async ({
    page,
  }) => {
    await page.goto(`/issues/mine${asAdmin}`);

    const button = page.getByRole("button", { name: /^Account:/u });

    await button.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("group", { name: "Account" })).toBeVisible();
    await page.keyboard.press("Escape");

    await expect(page.getByRole("group", { name: "Account" })).toBeHidden();
    await expect(button).toBeFocused();
  });

  test("the menu button collapses the rail, and it stays collapsed", async ({
    page,
  }) => {
    await page.goto(`/issues/mine${asAdmin}`);

    const menu = page.getByRole("button", { name: "Collapse menu" });

    await menu.focus();
    await page.keyboard.press("Enter");

    const expand = page.getByRole("button", { name: "Expand menu" });

    await expect(expand).toHaveAttribute("aria-expanded", "false");
    await expect(
      page
        .getByRole("navigation", { name: "Main menu" })
        .getByRole("link", { name: "Decisions" }),
    ).toHaveAttribute("title", "Decisions");

    await page.reload();
    await expect(
      page.getByRole("button", { name: "Expand menu" }),
    ).toBeVisible();
  });

  test("the theme switch toggles with the keyboard", async ({ page }) => {
    await page.goto(`/issues/mine${asAdmin}`);
    await page.getByRole("button", { name: /^Account:/u }).press("Enter");

    const toggle = page.getByRole("switch", { name: "Dark mode" });

    await toggle.focus();
    await page.keyboard.press("Space");

    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(page.locator("html")).toHaveClass(/\blight\b/u);
  });
});

/* At 1000 px the bar has one row. At 800 px it has two and a description. */
for (const [width, path, ready, role, last, name] of [
  [1000, "/admin/people", /^Dismiss Mei/u, "button", /^Account:/u, "People"],
  [800, "/projects/PLAT", "Add files", "link", "Project settings", /PLAT-12/u],
] as const)
  test(`the top bar does not cover a control of ${path} reached by keyboard`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 500 });
    await page.goto(`${path}${asAdmin}`);
    await expect(page.getByRole("button", { name: ready })).toBeVisible({
      timeout: 15_000,
    });

    const bar = page.getByRole("banner");
    const control = page.getByRole("link", { name }).first();

    const covered = async () => {
      const top = await bar.boundingBox();
      const box = await control.boundingBox();

      return box !== null && top !== null && box.y < top.y + top.height;
    };

    const { y } = (await control.boundingBox()) ?? { y: 0 };

    // Down until the bar covers the control, then on from the bar's last one.
    await page.mouse.move(width / 2, 300);
    await page.mouse.wheel(0, y - 40);
    await expect.poll(covered).toBe(true);
    await bar.getByRole(role, { name: last }).focus();
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
    await expect(covered()).resolves.toBe(false);
  });

test("the account button is marked until live updates are back", async ({
  page,
}) => {
  await page.goto(`/issues/mine${asAdmin}${updatesFail}`);

  const paused = page.getByRole("button", {
    name: "Account: Ada Kim. Live updates paused",
  });

  await expect(paused).toBeVisible({ timeout: 15_000 });
  await expect(paused.locator("svg")).toBeVisible();

  const working = page.getByRole("button", {
    name: "Account: Ada Kim",
    exact: true,
  });

  await expect(working).toBeVisible({ timeout: 30_000 });
  await expect(working.locator("svg")).toHaveCount(0);
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("the menu opens as a drawer, and Escape closes it", async ({ page }) => {
    await page.goto(`/issues/mine${asAdmin}`);

    await page.getByRole("button", { name: "Open menu" }).click();

    const close = page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("button", { name: "Close menu" });

    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");

    await expect(close).toBeHidden();
    await expect(page.getByRole("button", { name: "Open menu" })).toBeFocused();
  });

  test("following a link closes the drawer", async ({ page }) => {
    await page.goto(`/issues/mine${asAdmin}`);
    await page.getByRole("button", { name: "Open menu" }).click();
    await page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("link", { name: "Projects" })
      .click();

    await expect(page).toHaveURL(/\/projects$/u);
    await expect(
      page
        .getByRole("navigation", { name: "Main menu" })
        .getByRole("button", { name: "Close menu" }),
    ).toBeHidden();
  });

  test("turned sideways, the account menu scrolls down to Sign out", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 568, height: 320 });
    await page.goto(`/issues/mine${asAdmin}`);
    await page.getByRole("button", { name: /^Account:/u }).click();

    const panel = page.getByRole("group", { name: "Account" });

    await expect(panel).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await signOut(page);
    await expect(page).toHaveURL(/\/sign-in\b/u);
  });
});

test.describe("opening Subspace", () => {
  test("shows the opening page while the account loads slowly", async ({
    page,
  }) => {
    await page.goto("/awaiting-access?as=waiting&latency=2000");

    await expect(
      page.getByRole("status").filter({ hasText: "Opening Subspace" }),
    ).toBeAttached({ timeout: 10_000 });
    await expect(
      page.getByRole("heading", { level: 1, name: /You’re signed in/u }),
    ).toBeVisible({ timeout: 15_000 });
  });

  test("shows the problem page when the account does not load, then retries", async ({
    page,
  }) => {
    await page.goto(`/issues/mine${asAdmin}${accountFails}`);

    await expect(
      page.getByRole("heading", {
        level: 2,
        name: "This account did not load",
      }),
    ).toBeVisible();
    await expect(page).toHaveTitle("Problem · Subspace");
    await expect(page).toHaveURL(/\/issues\/mine/u);

    await page.getByRole("button", { name: "Try again" }).click();

    await expect(
      page.getByRole("heading", { level: 1, name: "My issues" }),
    ).toBeVisible();
    await expect(page).toHaveTitle("My issues · Subspace");
  });
});
