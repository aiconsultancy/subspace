import { expect, test } from "@playwright/test";

import { expectNoViolations, sideways } from "./helpers.ts";

const beacon =
  "/channels/00000000-0000-4000-8000-000000000040/00000000-0000-4000-8000-000000070001?tab=messages&as=admin&latency=0";

test("opens the crew comparison above a thread and returns to its draft", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(beacon);
  await page
    .getByRole("article")
    .filter({ has: page.getByRole("link", { name: /4 replies/u }) })
    .click();
  const reply = page.getByRole("textbox", { name: "Reply in the thread" });
  await reply.fill("Follow up on the plan charge");

  const action = page.getByRole("button", { name: "Crew diffs" });
  await action.click();
  const dialog = page.getByRole("dialog", { name: /Crew diffs/u });
  await dialog
    .getByRole("button", { name: "View diff for Lynx, portal" })
    .click();
  await dialog.getByRole("button", { name: "Committed" }).click();
  await expect(dialog.getByRole("group", { name: "Code block" })).toBeVisible();
  await expectNoViolations(page);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(action).toBeFocused();
  await expect(reply).toHaveValue("Follow up on the plan charge");
});

test("an observer reads crew diffs within the selected initiative without joining chat", async ({
  page,
}) => {
  await page.goto("/issues/mine?as=owner&latency=0");
  await page
    .getByRole("list", { name: "Work" })
    .getByRole("link", { name: "Channels" })
    .click();
  const navigator = page.getByRole("navigation", { name: "Channels" });

  const beaconDiff = navigator.getByRole("button", {
    name: "Beacon",
    exact: true,
  });

  await expect(beaconDiff).toBeVisible();
  await page
    .getByRole("button", { name: "Mobile client", exact: true })
    .click();
  await expect(beaconDiff).toBeHidden();
  await page
    .getByRole("button", { name: "Platform launch", exact: true })
    .click();
  await beaconDiff.click();
  const dialog = page.getByRole("dialog", { name: /Crew diffs/u });
  await dialog
    .getByRole("button", { name: "View diff for Lynx, portal" })
    .click();
  await expect(dialog.getByText("6 changed files")).toBeVisible();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(page.getByRole("textbox", { name: /^Message #/u })).toHaveCount(
    0,
  );
  await expect(navigator.getByRole("link", { name: /Comms/u })).toHaveCount(0);
});

test("keeps a crew patch readable at a narrow width", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(beacon);
  await page.getByRole("button", { name: "Crew diffs" }).click();
  const dialog = page.getByRole("dialog", { name: /Crew diffs/u });
  await dialog
    .getByRole("button", { name: "View diff for Lynx, portal" })
    .click();
  const moreFiles = dialog.getByRole("button", { name: "Load more files" });
  await moreFiles.focus();
  await moreFiles.press("Enter");
  await expect(
    dialog.getByRole("button", {
      name: /^src\/billing\/plan-changes\.test\.ts/u,
    }),
  ).toBeFocused();
  await dialog
    .getByRole("button", {
      name: /^src\/billing\/plan-changes\.ts/u,
    })
    .click();
  const code = dialog.getByRole("group", { name: "Code block" });
  await expect(code).toBeVisible();
  expect(
    await code.evaluate((element) => element.scrollWidth - element.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect(await sideways(page)).toBeLessThanOrEqual(1);
  const morePatch = dialog.getByRole("button", { name: "Load more patch" });
  await morePatch.focus();
  await morePatch.press("Enter");
  await expect(code).toContainText("+export const retries = 0;");
  await expect(code).toBeFocused();
  await dialog.getByRole("button", { name: "All checkouts" }).click();
  await expect(
    dialog.getByRole("button", { name: "View diff for Lynx, portal" }),
  ).toBeFocused();
  await dialog.getByRole("button", { name: "Close" }).click();
  await expect(
    page.getByRole("region", { name: "Messages", exact: true }),
  ).toBeVisible();
});
