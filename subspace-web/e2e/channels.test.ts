import { expect, test } from "@playwright/test";

import { expectNoViolations, expectTheme, sideways } from "./helpers.ts";

import type { Page } from "@playwright/test";

const fleet = "00000000-0000-4000-8000-000000000040";
const beacon = "00000000-0000-4000-8000-000000070001";
const harbour = "00000000-0000-4000-8000-000000070002";
const mock = "as=admin&latency=0";

/** The fleets each operator can use in Comms and Channels. */
const operators = [
  ["admin", ["Example fleet", "Training fleet"]],
  ["contributor", ["Example fleet"]],
] as const;

/** Each screen's address, and text of its own that shows once it has loaded. */
const screens = [
  ["/channels", ", 7 requests"],
  ["/channels/comms", "Rotate agent API tokens every 30 days"],
  [`/channels/${fleet}/${beacon}`, "Rotate agent API tokens every 30 days"],
  [`/channels/${fleet}/${harbour}?tab=history`, "Soak run 23 passed"],
  [
    `/channels/${fleet}/starbase?tab=messages`,
    "Nothing else holds up the release plan.",
  ],
  [`/channels/${fleet}/starbase?tab=messages&details=people`, "Here now"],
] as const;

function headline(page: Page, name: string) {
  return page.getByRole("main").getByRole("heading", { level: 3, name });
}

/** Lets the page's own refreshes run until it shows `text`. */
async function refreshUntil(page: Page, text: string) {
  await expect(async () => {
    await page.clock.runFor(15_000);
    await expect(page.getByText(text)).toBeVisible({ timeout: 500 });
  }).toPass();
}

/** The mock API refuses the next reads of the statuses, retries included. */
async function failStatuses(page: Page) {
  await page.evaluate(`import("/src/mocks/state.ts").then(({ failNext }) => {
    for (let count = 0; count < 12; count += 1)
      failNext({ status: 503, path: "/channel-statuses", method: "GET" });
  })`);
}

test("reads a status, its request and the ship's history", async ({ page }) => {
  await page.goto(`/channels/${fleet}/${beacon}?${mock}`);
  await expect(
    headline(page, "Changing plan works, and waits for three answers."),
  ).toBeVisible();
  await expectNoViolations(page);

  await page.getByRole("link", { name: "Status history" }).click();
  await expect(headline(page, "Tokens now carry their expiry")).toBeVisible();
  await expect(page.getByText(/· Revision 2 · Generated$/u)).toBeVisible();

  await page
    .getByRole("navigation", { name: "Channel views" })
    .getByRole("link", { name: "Status", exact: true })
    .click();
  await page.getByRole("link", { name: "View decision" }).first().click();
  await expect(page).toHaveURL(/\/decisions\/D-00023-WEB/u);
});

test("the list stays still while Tab moves over rows in view", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 320 });
  await page.goto(`/channels/comms?${mock}`);

  const list = page.getByRole("navigation", { name: "Channels" });
  const row = list.getByRole("link", { name: /^Harbour/u });
  const scrolled = async () => list.evaluate((nav) => nav.scrollTop);

  await list.getByRole("link").last().focus();
  await expect(row).toBeInViewport({ ratio: 1 });

  const before = await scrolled();

  expect(before).toBeGreaterThan(200);

  await expect(async () => {
    await page.keyboard.press("Shift+Tab");
    await expect(row).toBeFocused({ timeout: 100 });
  }).toPass();
  await expect(scrolled()).resolves.toBe(before);
});

for (const [persona, fleets] of operators)
  test(`shows ${persona} the fleets they operate`, async ({ page }) => {
    await page.goto(`/channels/comms?as=${persona}&latency=0`);

    const rail = page.getByRole("list", { name: "Work" });
    await expect(rail.getByRole("link", { name: /^Inbox/u })).toBeVisible();

    await expect(rail.getByRole("link", { name: /^Channels/u })).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Channels" })
        .getByRole("region")
        .getByRole("button", { name: /fleet$/u }),
    ).toHaveText([...fleets]);
    await expectNoViolations(page);
  });

for (const persona of ["owner", "viewer"] as const)
  test(`shows ${persona} crew diffs and keeps chat closed`, async ({
    page,
  }) => {
    await page.goto(`/channels/comms?as=${persona}&latency=0`);

    const rail = page.getByRole("list", { name: "Work" });

    await expect(rail.getByRole("link", { name: /^Inbox/u })).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "You can’t see this page" }),
    ).toBeVisible();
    await rail.getByRole("link", { name: "Channels", exact: true }).click();

    const list = page.getByRole("navigation", { name: "Channels" });

    await expect(
      list
        .getByRole("region", { name: "Example fleet crew" })
        .getByRole("button", { name: "Beacon", exact: true }),
    ).toBeVisible();
    await expect(list.getByRole("link")).toHaveCount(0);
    await expect(list.getByRole("button", { name: /fleet$/u })).toHaveCount(0);
    await expectNoViolations(page);
  });

test("reads the references of a status in one call and shows a pull request's card", async ({
  page,
}) => {
  const calls: unknown[] = [];

  page.on("request", (request) => {
    if (request.url().endsWith("/api/v1/resolve"))
      calls.push(request.postDataJSON());
  });
  await page.goto(`/channels/${fleet}/starbase?${mock}`);

  const tile = page.getByRole("link", { name: "marsh/tracker#43" });
  await expect(tile).toHaveAttribute(
    "href",
    "https://github.com/marsh/tracker/pull/43",
  );
  await expectNoViolations(page);
  await tile.hover();
  await expect(page.getByRole("tooltip")).toContainText(
    "stream-reconnect-backoff into main",
  );
  expect(calls).toStrictEqual([
    {
      references: expect.arrayContaining(["marsh/tracker#43", "WEB-4"]),
    },
  ]);
});

test("loads the older revisions of a long history", async ({ page }) => {
  await page.goto(`/channels/${fleet}/${harbour}?tab=history&${mock}`);

  const entries = page
    .getByRole("list", { name: "Earlier statuses" })
    .getByRole("listitem");

  await expect(entries).toHaveCount(20);
  await page.getByRole("button", { name: "Older revisions" }).click();
  await expect(entries).toHaveCount(23);
});

test("keeps the focus on the button while older revisions load", async ({
  page,
}) => {
  await page.goto(`/channels/${fleet}/${harbour}?tab=history&${mock}`);

  const older = page.getByRole("button", { name: "Older revisions" });
  await expect(older).toBeVisible();

  // The next read stays unanswered for the rest of the test.
  await page.evaluate(`import("/src/mocks/state.ts").then(({ setLatency }) => {
    setLatency(600_000);
  })`);
  await older.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Loading…" })).toBeFocused();
});

test("keeps the last status, unverified, when a refresh fails", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto(`/channels/${fleet}/${harbour}?${mock}`);

  const status = headline(page, "The comment limit is holding under load");
  await expect(status).toBeVisible();
  await expect(page.getByText("Nothing needed from you")).toBeVisible();

  await failStatuses(page);
  await refreshUntil(page, "Status unverified");
  await expect(status).toBeVisible();
  await expect(page.getByText("Nothing needed from you")).toBeHidden();

  await refreshUntil(page, "Nothing needed from you");
  await expect(page.getByText("Status unverified")).toBeHidden();
});

for (const [width, height] of [
  [390, 480],
  [1100, 320],
] as const)
  test(`Comms keeps its height above a long list at ${width} px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto(`/channels?${mock}`);

    const list = page.getByRole("navigation", { name: "Channels" });
    const channel = list.getByRole("link", { name: /^Beacon/u });
    await expect(channel).toBeVisible();
    expect(
      await list.evaluate((nav) => nav.scrollHeight - nav.clientHeight),
    ).toBeGreaterThan(100);

    const row = await channel.boundingBox();
    const comms = list.getByRole("link", { name: /^Comms/u });

    expect((await comms.boundingBox())?.height).toBe(row?.height);
    await expect(list.getByLabel("Initiative")).toHaveCount(0);
  });

test("shows the list and the channel as separate screens on a phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/channels?${mock}`);

  const list = page.getByRole("navigation", { name: "Channels" });
  await expect(list).toBeVisible();
  await expectNoViolations(page);

  await list.getByRole("link", { name: /^Beacon/u }).click();
  await expect(
    headline(page, "Changing plan works, and waits for three answers."),
  ).toBeVisible();
  await expect(list).toBeHidden();

  await page.getByRole("link", { name: "Back to channels" }).click();
  await expect(list).toBeVisible();
});

for (const theme of ["dark", "light"] as const)
  for (const width of [1440, 1100, 820, 390, 320])
    test(`never scrolls sideways at ${width} px in the ${theme} theme`, async ({
      page,
    }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
      await page.setViewportSize({ width, height: 900 });

      for (const [address, content] of screens) {
        await page.goto(
          `${address}${address.includes("?") ? "&" : "?"}${mock}`,
        );
        await expectTheme(page, theme);
        await expect(page.getByRole("main").getByText(content)).toBeVisible();
        expect(await sideways(page), address).toBe(0);
      }
    });
