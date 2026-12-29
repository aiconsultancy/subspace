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
    const thread = details(page).getByRole("region", { name: "Thread" });

    expect(
      await thread.evaluate((area) => area.scrollWidth - area.clientWidth),
    ).toBe(0);
    expect(await sideways(page)).toBe(0);
    await expectNoViolations(page);

    await details(page).getByRole("link", { name: "People" }).click();
    await expect(
      details(page).getByRole("heading", { name: "Here now" }),
    ).toBeVisible();
    expect(await sideways(page)).toBe(0);
    await expectNoViolations(page);
  });

const beaconMessages = `/channels/${fleet}/${beacon}?tab=messages&${mock}`;

const answered = (page: Page) =>
  messages(page)
    .getByRole("article")
    .filter({
      has: page.getByRole("link", { name: /4 replies/u }),
    });

test("opens an existing thread from the message, leaving controls and selections alone", async ({
  page,
}) => {
  await page.goto(beaconMessages);

  const row = answered(page);
  const reaction = row.getByRole("button", { name: "Thumbs up for ada" });

  await row.hover();
  await reaction.click();
  await expect(reaction).toHaveAttribute("aria-pressed", "true");
  await expect(details(page)).toBeHidden();

  const text = row.getByRole("paragraph").last();
  const bounds = await text.boundingBox();

  if (!bounds) throw new Error("Missing message text");

  await page.mouse.move(bounds.x + 10, bounds.y + 8);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 90, bounds.y + 8, { steps: 4 });
  await page.mouse.up();
  expect(
    await text.evaluate(
      (element) => element.ownerDocument.getSelection()?.isCollapsed,
    ),
  ).toBe(false);
  await expect(details(page)).toBeHidden();

  await text.click();
  await expect(details(page)).toBeFocused();
  await expect(details(page)).toContainText("Example fleet · #example-beacon");
  await expect(row).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await text.evaluate((area) => {
    const range = area.ownerDocument.createRange();
    range.selectNodeContents(area);

    const selection = area.ownerDocument.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  });
  // The avatar does not clear a selection, so clicking it tests an old one.
  await row.click({ position: { x: 16, y: 16 } });
  await expect(details(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
  await row.press("Enter");
  await expect(details(page)).toBeFocused();
  await page.keyboard.press("Escape");

  const newest = messages(page).getByRole("article").last();
  await newest.click();
  await expect(details(page)).toBeHidden();
  await newest.getByRole("note", { name: "Request status" }).click();
  await expect(details(page)).toBeHidden();
  await newest.getByRole("link", { name: "Reply to ada" }).click();
  await expect(details(page).getByRole("textbox")).toBeFocused();
});

test("cancels a reaction press released over message padding", async ({
  page,
}) => {
  await page.goto(beaconMessages);

  const row = answered(page);
  const reaction = row.getByRole("button", { name: "Thumbs up for ada" });

  await row.hover();
  await expect(reaction).toHaveAttribute("aria-pressed", "false");
  const button = await reaction.boundingBox();
  const article = await row.boundingBox();

  if (!button || !article) throw new Error("Missing message or reaction");

  await page.mouse.move(
    button.x + button.width / 2,
    button.y + button.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(article.x + 2, article.y + article.height / 2);
  await page.mouse.up();

  await expect(details(page)).toBeHidden();
  await expect(reaction).toHaveAttribute("aria-pressed", "false");
});

test("lets a double-click select a word before a thread can move it", async ({
  page,
}) => {
  await page.goto(beaconMessages);

  const text = answered(page).getByRole("paragraph").last();

  await expect(text).toBeInViewport();
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));

  const position = { x: 28, y: 9 };

  await text.click({ position });
  await page.clock.fastForward(400);
  await expect(details(page)).toBeHidden();
  await text.click({ position, clickCount: 2 });
  await page.clock.fastForward(500);
  expect(
    await text.evaluate(
      (area) => area.ownerDocument.getSelection()?.isCollapsed,
    ),
  ).toBe(false);
  await expect(details(page)).toBeHidden();
});

test("cancels a pending click on message text on the first history change", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(beaconMessages);
  const panel = details(page);
  const row = answered(page);
  await row.getByRole("link", { name: /4 replies/u }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("link", { name: "Close details" }).click();
  await expect(panel).toBeHidden();
  const text = row.getByRole("paragraph").last();
  await expect(text).toBeInViewport();

  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 60_000));
  await text.click({ position: { x: 28, y: 9 } });
  await expect(panel).toBeHidden();

  await page.goBack();
  await expect(panel).toBeVisible();
  await page.goForward();
  await expect(panel).toBeHidden();
  await page.clock.fastForward(500);
  await expect(panel).toBeHidden();
});

test("resizes both panes independently, remembers the widths and resets them", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(beaconMessages);
  await answered(page).click();

  const list = page.getByRole("separator", { name: "Resize channel list" });
  const thread = page.getByRole("separator", { name: "Resize thread" });
  const start = await thread.boundingBox();

  if (!start) throw new Error("Missing thread divider");

  const half = Number(await thread.getAttribute("aria-valuenow"));

  expect(await messages(page).evaluate((area) => area.clientWidth)).toBeCloseTo(
    half,
    -1,
  );

  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(
    start.x + start.width / 2 - 60,
    start.y + start.height / 2,
    { steps: 4 },
  );
  await page.mouse.up();
  await expect(thread).toHaveAttribute("aria-valuenow", String(half + 60));
  await thread.press("ArrowRight");
  await list.press("ArrowRight");
  await expect(list).toHaveAttribute("aria-valuenow", "248");
  await expect(thread).toHaveAttribute("aria-valuenow", String(half + 44));
  await page.reload();
  await expect(thread).toHaveAttribute("aria-valuenow", String(half + 44));
  await expect(list).toHaveAttribute("aria-valuenow", "248");

  await list.press("Enter");
  await thread.dblclick();
  await expect(list).toHaveAttribute("aria-valuenow", "232");
  await expect(thread).toHaveAttribute("aria-valuenow", String(half));
  await expectNoViolations(page);
});

test("keeps chosen widths across narrow windows and interrupted drags", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(beaconMessages);
  await answered(page).click();

  const thread = page.getByRole("separator", { name: "Resize thread" });
  await thread.press("ArrowLeft");

  const chosen = Number(await thread.getAttribute("aria-valuenow"));

  await page.setViewportSize({ width: 1280, height: 900 });
  await expect
    .poll(async () => Number(await thread.getAttribute("aria-valuenow")))
    .toBeLessThan(chosen);
  await thread.press("ArrowLeft");
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen));

  const edge = await thread.boundingBox();

  if (!edge) throw new Error("Missing thread divider");

  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 40, edge.y + edge.height / 2);
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen - 40));
  await thread.dispatchEvent("pointercancel");
  await page.mouse.up();
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen));

  // Removing a captured divider also cancels a preview.
  await page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 + 40, edge.y + edge.height / 2);
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen - 40));
  await page.setViewportSize({ width: 390, height: 740 });
  await expect(thread).toBeHidden();
  await page.mouse.up();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen));
});

test("cancels a channel list resize when its divider leaves the layout", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(beaconMessages);
  const list = page.getByRole("separator", { name: "Resize channel list" });
  const start = await list.boundingBox();

  if (!start) throw new Error("Missing list divider");
  const width = Number(await list.getAttribute("aria-valuenow"));
  await list.hover();
  await page.mouse.down();
  await page.mouse.move(
    start.x + start.width / 2 + 40,
    start.y + start.height / 2,
  );
  await expect(list).toHaveAttribute("aria-valuenow", String(width + 40));
  await page.setViewportSize({ width: 700, height: 800 });
  await expect(list).toBeHidden();
  await page.mouse.up();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(list).toHaveAttribute("aria-valuenow", String(width));
});

test("keeps Thread and People widths during a visit without storage", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.addInitScript(() => {
    // Mock sign-in uses session storage. Refuse local preferences only.
    const save = Storage.prototype.setItem;
    Object.defineProperty(Storage.prototype, "setItem", {
      value(this: Storage, key: string, value: string) {
        if (this === localStorage && key.startsWith("subspace.channels."))
          throw new Error("Storage unavailable");
        save.call(this, key, value);
      },
    });
  });

  await page.goto(beaconMessages);
  await answered(page).click();
  const thread = page.getByRole("separator", { name: "Resize thread" });
  await thread.press("ArrowLeft");

  const chosen = Number(await thread.getAttribute("aria-valuenow"));
  const ships = page.getByRole("region", { name: "Example fleet" });
  await ships.getByRole("link", { name: /^starbase/u }).click();
  await ships.getByRole("link", { name: /^Beacon/u }).click();
  await page.getByRole("link", { name: "Messages", exact: true }).click();
  await answered(page).click();
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen));
  const panel = details(page);
  const people = page.getByRole("separator", { name: "Resize people" });
  await panel.getByRole("link", { name: "People" }).click();
  await expect(people).toHaveAttribute("aria-valuenow", "310");
  await people.press("ArrowLeft");
  await panel.getByRole("link", { name: "Thread" }).click();
  await expect(thread).toHaveAttribute("aria-valuenow", String(chosen));
  await thread.press("Enter");
  await panel.getByRole("link", { name: "People" }).click();
  await expect(people).toHaveAttribute("aria-valuenow", "326");
});

test("keeps the reply box at the foot of short threads and the drafts through expansion and reflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(starbase);
  const channel = page.getByRole("textbox", { name: /^Message #/u });
  const reply = details(page).getByRole("textbox");
  await channel.fill("Channel draft");
  await messages(page)
    .getByRole("link", { name: /1 reply/u })
    .first()
    .click();
  await expect(reply).toBeInViewport();
  expect(
    await reply.evaluate((box) => box.getBoundingClientRect().top),
  ).toBeGreaterThan(750);

  await reply.fill("Thread draft");
  await page.getByRole("button", { name: "Expand thread" }).click();
  await expect(messages(page)).toBeHidden();
  await expect(reply).toHaveValue("Thread draft");
  await page.getByRole("button", { name: "Restore split view" }).click();
  await expect(channel).toHaveValue("Channel draft");

  await page.setViewportSize({ width: 390, height: 740 });
  await expect(messages(page)).toBeHidden();
  await expect(
    details(page).getByRole("link", { name: "Close details" }),
  ).toBeFocused();
  await expect(reply).toHaveValue("Thread draft");
  await expect(reply).toBeInViewport();
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(channel).toHaveValue("Channel draft");
  await expect(reply).toHaveValue("Thread draft");
});

for (const focusOn of [
  "Resize channel list",
  "Resize people",
  "Resize thread",
  "channel composer",
]) {
  test(`moves focus into the thread when narrowing from the ${focusOn}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto(starbase);
    await messages(page)
      .getByRole("link", { name: /1 reply/u })
      .first()
      .click();

    const channel = page.getByRole("textbox", { name: /^Message #/u });
    await channel.fill("Channel draft");

    if (focusOn === "Resize people")
      await details(page).getByRole("link", { name: "People" }).click();

    const focused =
      focusOn === "channel composer"
        ? channel
        : page.getByRole("separator", { name: focusOn });

    await focused.focus();
    await expect(focused).toBeFocused();

    await page.setViewportSize({ width: 390, height: 740 });
    await expect(
      details(page).getByRole("link", { name: "Close details" }),
    ).toBeFocused();
    await expect(channel).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(details(page)).toBeHidden();
    await expect(channel).toHaveValue("Channel draft");
  });
}

test("moves focus from the list divider to the visible channels control without details", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(starbase);

  const narrow = async () => {
    await page.getByRole("separator", { name: "Resize channel list" }).focus();
    await page.setViewportSize({ width: 390, height: 740 });
  };

  await narrow();
  await expect(
    page.getByRole("link", { name: "Channel details" }),
  ).toBeFocused();
  await page.setViewportSize({ width: 1600, height: 900 });
  await page
    .getByRole("navigation", { name: "Channels" })
    .getByRole("link", { name: /^Comms/u })
    .click();
  await expect(
    page.getByRole("heading", { name: "Comms", exact: true }),
  ).toBeVisible();
  await narrow();
  await expect(
    page.getByRole("link", { name: "Back to channels" }),
  ).toBeFocused();
});

test("returns focus to the message that opens a thread over People", async ({
  page,
}) => {
  // People fits beside the channel at this width, but the thread covers it.
  await page.setViewportSize({ width: 1152, height: 900 });
  await page.goto(beaconMessages);
  await page.getByRole("link", { name: "Channel details" }).click();
  await expect(
    page.getByRole("separator", { name: "Resize people" }),
  ).toBeVisible();
  const row = answered(page);

  await row.press("Enter");
  await expect(messages(page)).toBeHidden();
  await expect(details(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(row).toBeFocused();
});

test.describe("touch", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 740 } });

  test("opens replies by tapping the message body and returns to it", async ({
    page,
  }) => {
    await page.goto(beaconMessages);
    await answered(page).getByRole("paragraph").last().tap();
    await expect(details(page)).toBeVisible();
    await expect(messages(page)).toBeHidden();
    await details(page).getByRole("link", { name: "Close details" }).tap();
    await expect(answered(page)).toBeInViewport();
  });
});
