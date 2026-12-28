import { expect, test } from "@playwright/test";

import { expectNoViolations, sideways } from "./helpers.ts";

import type { Page } from "@playwright/test";

const fleet = "00000000-0000-4000-8000-000000000040";
const beacon = "00000000-0000-4000-8000-000000070001";
const mock = "as=admin&latency=0";
const starbase = `/channels/${fleet}/starbase?tab=messages&${mock}`;

const messages = (page: Page) =>
  page.getByRole("region", { name: "Messages", exact: true });

const details = (page: Page) =>
  page.getByRole("complementary", { name: "Channel details" });

/** Has Joe say something in Beacon, on the mock server. */
const sayInBeacon = (text: string) => `(async () => {
  const { chatServer } = await import("/src/mocks/chat.ts");
  const { exampleFleet } = await import("/src/mocks/fixtures/fleets.ts");
  const { channel } = exampleFleet.ships.find(({ id }) => id === "${beacon}");

  chatServer(exampleFleet.irc.host).say({
    channel, nick: "joe", command: "PRIVMSG",
    text: ${JSON.stringify(text)}, tags: {}, time: Date.now(),
  });
})()`;

test("sends a message to an officer, and replies in its thread", async ({
  page,
}) => {
  await page.goto(starbase);
  await expect(
    messages(page).getByText("Nothing else holds up the release plan."),
  ).toBeInViewport();
  await expectNoViolations(page);

  const box = page.getByRole("textbox", { name: /^Message #/u });

  // The names open above the box, and nothing else moves.
  const place = await box.boundingBox();

  await box.pressSequentially("@");
  await box.press("ArrowUp");
  await expect(page.getByRole("option").last()).toBeInViewport({ ratio: 0.99 });
  expect(await box.boundingBox()).toStrictEqual(place);

  await box.fill("@row");
  await page.getByRole("option", { name: /Rowan/u }).click();
  await box.pressSequentially("what is next?");
  await box.press("Shift+Enter");
  await box.pressSequentially("<b>And after that?</b>");
  await box.press("Enter");
  await expect(box).toHaveValue("");

  const sent = messages(page)
    .getByRole("article", { name: "Message from ada" })
    .last();

  await expect(sent).toContainText("what is next?");
  await expect(sent).toContainText("<b>And after that?</b>");
  await expect(sent).toBeInViewport();

  await sent.hover();
  await sent.getByRole("link", { name: "Reply to ada" }).click();

  const reply = page.getByRole("textbox", { name: "Reply in the thread" });

  await expect(reply).toBeFocused();
  await reply.fill("The portal, I think.");
  await reply.press("Enter");
  await expect(details(page).getByText("The portal, I think.")).toBeVisible();
  await expect(sent.getByRole("link", { name: /1 reply/u })).toBeVisible();
  await expectNoViolations(page);

  await reply.press("Escape");
  await expect(details(page)).toBeHidden();
});

test("keeps what was being written, and reads what came in meanwhile", async ({
  page,
}) => {
  await page.goto(starbase);
  await page.getByRole("textbox", { name: /^Message #/u }).fill("Not yet");

  const list = page.getByRole("navigation", { name: "Channels" });
  const ships = list.getByRole("region", { name: "Example fleet" });
  const row = ships.getByRole("link", { name: /^Beacon/u });

  await row.click();
  await page.getByRole("link", { name: "Messages", exact: true }).click();
  await expect(
    messages(page).getByText("Please try the whole page"),
  ).toBeInViewport();

  // Joe answered in a thread, which reading the channel does not open.
  await expect(row).toHaveAccessibleName(/1 message for you/u);
  await messages(page)
    .getByRole("link", { name: /4 replies/u })
    .click();
  await expect(row).not.toHaveAccessibleName(/unread/u);

  await ships.getByRole("link", { name: /^starbase/u }).click();
  await page.getByRole("link", { name: "Messages", exact: true }).click();
  await expect(page.getByRole("textbox", { name: /^Message #/u })).toHaveValue(
    "Not yet",
  );

  await page.evaluate(sayInBeacon("@ada The gateway is ready for you."));
  await expect(row).toHaveAccessibleName(/1 message for you/u);

  await list.getByRole("link", { name: /^Comms/u }).click();
  await page
    .getByRole("main")
    .getByRole("link", { name: /The gateway is ready for you/u })
    .click();
  await expect(
    page.getByText("The gateway is ready for you.").first(),
  ).toBeInViewport();
  await expect(row).not.toHaveAccessibleName(/unread/u);
});

test("keeps its place in the history while older messages load", async ({
  page,
}) => {
  await page.goto(`/channels/${fleet}/${beacon}?tab=messages&${mock}`);

  const list = messages(page);
  const newest = list.getByText("Please try the whole page");
  const start = list.getByText("No earlier messages");

  await expect(newest).toBeInViewport();
  await expect(start).toHaveCount(0);

  await list.evaluate((region) => {
    region.scrollTop = 0;
  });

  // The messages that came before are now above the one that was the first.
  await expect(start).toHaveCount(1);
  await expect(list.getByText(/^Run 30 of/u)).toBeInViewport();
  await expect(start).not.toBeInViewport();

  // Only what is near the screen is drawn.
  expect(await list.getByRole("article").count()).toBeLessThan(90);

  await page.getByRole("button", { name: "Jump to newest" }).click();
  await expect(newest).toBeInViewport();
});

for (const width of [1440, 820, 320])
  test(`a thread and the people fit at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(starbase);
    await messages(page)
      .getByRole("link", { name: /1 reply/u })
      .first()
      .click();
    await expect(
      details(page).getByText("which of the two do I look at first?"),
    ).toBeVisible();
    expect(await sideways(page)).toBe(0);
    await expectNoViolations(page);

    await details(page).getByRole("link", { name: "People" }).click();
    await expect(
      details(page).getByRole("heading", { name: "Here now" }),
    ).toBeVisible();
    expect(await sideways(page)).toBe(0);
    await expectNoViolations(page);
  });
