import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

test("the Inbox badge is part of the rail link's accessible name", async ({
  page,
}) => {
  await page.goto("/inbox?as=contributor&latency=0");

  await expect(
    page.getByRole("link", { name: "Inbox 6 unread", exact: true }),
  ).toBeVisible();
  await expectNoViolations(page);
});

test("the inbox fits a phone and opens a notification by keyboard", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/inbox?as=contributor&latency=0&from=agents");

  await expect(
    page.getByRole("heading", { name: "Inbox", level: 1 }),
  ).toBeVisible();

  const notification = page.getByRole("button", {
    name: "Progress on PLAT-31",
    exact: true,
  });

  await expect(notification).toBeVisible();

  const overflow = await page
    .locator("html")
    .evaluate((root) => root.scrollWidth - root.clientWidth);

  expect(overflow).toBe(0);
  await notification.focus();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("heading", { name: "PLAT-31", level: 1 }),
  ).toBeVisible();
  await expect(
    page.locator("article").filter({ hasText: "Ready for review." }),
  ).toBeFocused();
});
