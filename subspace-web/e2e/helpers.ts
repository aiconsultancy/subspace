/** Steps the end-to-end tests share. */
import { AxeBuilder } from "@axe-core/playwright";
import { expect } from "@playwright/test";

import type { Locator, Page } from "@playwright/test";

/** The page has no accessibility violations axe can find. */
export async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

/** Signs out from the account menu. */
export async function signOut(page: Page) {
  await page.getByRole("button", { name: /^Account:/u }).click();
  await page
    .getByRole("group", { name: "Account" })
    .getByRole("button", { name: "Sign out" })
    .click();
}

/** Pastes a small picture, as a screenshot from the clipboard would be. */
export async function pastePicture(page: Page, name: string) {
  await page.locator("body").evaluate((body, fileName) => {
    const view = body.ownerDocument.defaultView;

    if (!view) throw new Error("Missing browser window.");

    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPZ8AAAAASUVORK5CYII=";

    const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
    const data = new view.DataTransfer();

    data.items.add(new view.File([bytes], fileName, { type: "image/png" }));
    body.dispatchEvent(
      new view.ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    );
  }, name);
}

/** A state update can cancel and replace a transition while axe waits for it. */
export async function settled(control: Locator) {
  await expect
    .poll(async () =>
      control.evaluate((element) =>
        element
          .getAnimations({ subtree: true })
          .some(
            (animation: {
              readonly pending: boolean;
              readonly playState: string;
            }) => animation.pending || animation.playState === "running",
          ),
      ),
    )
    .toBe(false);
}

/**
 * A drawer asked before dropping a draft: it stays fully open where it was,
 * with focus on "Keep editing".
 */
export async function expectHeldOpen(dialog: Locator) {
  await settled(dialog);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(
    dialog.getByRole("button", { name: "Keep editing" }),
  ).toBeFocused();
}

/** What a link or a button led to is on the screen, clear of the top bar. */
export async function expectBelowTopBar(target: Locator) {
  await expect(target).toBeInViewport();
  await expect
    .poll(async () => {
      const bar = await target.page().getByRole("banner").boundingBox();
      const box = await target.boundingBox();

      return (box?.y ?? 0) - (bar?.y ?? 0) - (bar?.height ?? 0);
    })
    .toBeGreaterThanOrEqual(0);
}

/** The page shows the theme the test stored, not the default. */
export async function expectTheme(page: Page, theme: "dark" | "light") {
  await expect(page.locator("html")).toHaveCSS("color-scheme", theme);
}

/** How far the page, or any part that scrolls, reaches past its width. */
export async function sideways(page: Page) {
  return page
    .locator("html")
    .evaluate((root) =>
      Math.max(
        root.scrollWidth - root.clientWidth,
        ...[...root.querySelectorAll("main, main nav, main [role=region]")].map(
          (part) => part.scrollWidth - part.clientWidth,
        ),
      ),
    );
}
