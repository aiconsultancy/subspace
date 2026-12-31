import { expect, test } from "@playwright/test";

import {
  expectBelowTopBar,
  expectNoViolations,
  expectTheme,
  sideways,
} from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const brief = "/projects/WEB/documents/00000000-0000-4000-8000-000000046101";
const asContributor = "as=contributor&latency=0";

const thread = (page: Page, text: string) =>
  page
    .getByRole("region", { name: "Comments" })
    .locator('li[id^="thread-"]')
    .filter({ hasText: text });

const offer = (page: Page) =>
  page.getByRole("button", { name: "Comment on the selected text" });

/** Selects "The", the first word of a paragraph. */
const selectWord = async (page: Page) =>
  page
    .getByText("The portal shows customers")
    .dblclick({ position: { x: 5, y: 8 } });

test("comments on a passage, replies, resolves, and opens a comment from the inbox", async ({
  page,
}) => {
  await page.goto(`${brief}?${asContributor}`);

  const text = page.getByRole("article", { name: "Customer portal brief" });

  // Three clicks select the paragraph, as anywhere.
  await text.getByText("The portal shows customers").click({ clickCount: 3 });
  await offer(page).click();

  const box = page.getByRole("textbox", { name: "Add a comment" });

  await expect(box).toBeFocused();
  await expectBelowTopBar(box);
  await page.keyboard.type("Is this all of them?");
  await page.getByRole("button", { name: "Comment", exact: true }).click();

  const mine = thread(page, "Is this all of them?");

  await expect(mine).toContainText("“The portal shows customers");
  await expect(box).toHaveValue("");

  await mine.getByRole("button", { name: "Reply" }).click();
  await page.keyboard.type("Yes, it is.");
  await mine.getByRole("button", { name: "Reply" }).click();
  await expect(mine.getByRole("article")).toHaveCount(2);

  // A press on the mark leads to the thread, and the quote leads back.
  const mark = text.locator("mark").filter({ hasText: "The portal shows" });

  await mark.click();
  await expect(mine).toBeFocused();
  await expectBelowTopBar(mine);
  await mine.getByRole("button", { name: /^Show in the text/u }).click();
  await expect(
    text.getByRole("button", {
      name: /^Comment by Rui Barros on “The portal/u,
    }),
  ).toBeFocused();
  await expectBelowTopBar(mark);

  await mine.getByRole("button", { name: "Resolve thread" }).click();
  await expect(mine).toContainText("Resolved by Rui Barros");
  await expect(mark).toHaveCount(0);

  await page.getByRole("link", { name: /^Inbox/u }).click();
  await page
    .getByRole("link", { name: "Customer portal brief" })
    .first()
    .click();

  const linked = thread(page, "Is it a goal or a hope?").getByRole("article");

  await expect(linked.first()).toBeFocused();
  await expectBelowTopBar(linked.first());
});

test("comments on a passage by keyboard", async ({ page }) => {
  await page.goto(`${brief}?${asContributor}`);

  // Without caret browsing, the keys only change what is selected already.
  await selectWord(page);

  for (const _ of " portal") await page.keyboard.press("Shift+ArrowRight");

  await expect(offer(page)).toBeVisible();
  // After the project in the path above the text, before every mark.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(offer(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("textbox", { name: "Add a comment" }),
  ).toBeFocused();
  await expect(page.getByText("“The portal”")).toBeVisible();
});

for (const theme of ["dark", "light"] as const)
  test(`the comments have no accessibility violations in the ${theme} theme`, async ({
    page,
  }) => {
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto(`${brief}?${asContributor}`);
    await expect(thread(page, "Is it a goal or a hope?")).toBeVisible();
    await expectTheme(page, theme);
    await selectWord(page);
    await expect(offer(page)).toBeVisible();
    await expectNoViolations(page);
  });

test("the editor shows when it opens over a link to a comment under it", async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 720 });
  await page.goto(
    `${brief}?${asContributor}#comment-00000000-0000-4000-8000-000000009304`,
  );
  await expect(
    thread(page, "I send this page to everyone").getByRole("article"),
  ).toBeFocused();
  await page.getByRole("button", { name: "Edit document" }).click();
  await expectBelowTopBar(page.getByRole("textbox", { name: "Title" }));
});

test("Forward shows the linked comment after restoring scroll on a narrow screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 800, height: 560 });
  await page.goto(`/inbox?${asContributor}`);
  await page
    .getByRole("link", { name: "Customer portal brief" })
    .first()
    .click();

  const linked = thread(page, "Is it a goal or a hope?")
    .getByRole("article")
    .first();

  await expect(linked).toBeFocused();
  await expect(linked).toBeInViewport();
  await page.mouse.wheel(0, -3000);
  await expect(linked).not.toBeInViewport();
  await page.goBack();
  await expect(
    page.getByRole("heading", { name: "Inbox", exact: true }),
  ).toBeVisible();
  await page.goForward();
  await expect(linked).toBeFocused();
  await expect(linked).toBeInViewport();
});

test.describe("beside the text", () => {
  // Both the text and its comments are longer than this window.
  test.use({ viewport: { width: 1100, height: 560 } });

  const goal = "Is it a goal or a hope?";

  const column = (page: Page) =>
    page.getByRole("group", { name: "Side column" }).locator("..");

  /** How far the page and the column have scrolled. */
  const scrolled = async (page: Page) =>
    Promise.all(
      [page.locator("html"), column(page)].map(async (part) =>
        part.evaluate((element) => Math.round(element.scrollTop)),
      ),
    );

  /** All of it shows, but for a part of a pixel. */
  const expectWhole = async (target: Locator) =>
    expect(target).toBeInViewport({ ratio: 0.99 });

  test("a new comment leaves its passage where it is", async ({ page }) => {
    await page.goto(`${brief}?${asContributor}`);
    await expect(thread(page, goal)).toBeVisible();
    await page.mouse.move(500, 300);
    await page.mouse.wheel(0, 60);
    await expect.poll(async () => scrolled(page)).toStrictEqual([60, 0]);
    await selectWord(page);
    await offer(page).click();

    const box = page.getByRole("textbox", { name: "Add a comment" });

    await expect(box).toBeFocused();
    await expectWhole(box);
    // The column would cut the list, which opens under its last text box.
    await page.keyboard.type("Who are they, @J");
    await expectWhole(page.getByRole("listbox"));
    expect((await scrolled(page))[0]).toBe(60);
    await expectWhole(page.getByText("The portal shows customers"));
    await expect(column(page)).toHaveJSProperty("scrollLeft", 0);
    expect(
      await column(page).evaluate(
        ({ scrollWidth, clientWidth }) => scrollWidth - clientWidth,
      ),
    ).toBe(0);
    expect(await sideways(page)).toBe(0);
  });

  test("a mark moves the comments, and a quote moves the text", async ({
    page,
  }) => {
    await page.goto(`${brief}?${asContributor}`);

    const text = page.getByRole("article", { name: "Customer portal brief" });
    const mark = text.locator("mark").filter({ hasText: "under 8" });

    await expect(thread(page, goal)).not.toBeInViewport();
    await mark.scrollIntoViewIfNeeded();

    const [reading] = await scrolled(page);

    await mark.click();
    await expect(thread(page, goal)).toBeFocused();
    await expectWhole(thread(page, goal));
    expect((await scrolled(page))[0]).toBe(reading);

    await page.mouse.move(500, 300);
    await page.mouse.wheel(0, -2000);
    await expect(mark).not.toBeInViewport();

    const [, discussing] = await scrolled(page);

    await thread(page, goal)
      .getByRole("button", { name: /^Show in the text/u })
      .click();
    await expectWhole(mark);
    expect((await scrolled(page))[1]).toBe(discussing);
  });

  test("a comment that a link names shows with its passage", async ({
    page,
  }) => {
    await page.goto(
      `${brief}?${asContributor}#comment-00000000-0000-4000-8000-000000009308`,
    );

    const linked = thread(page, goal).getByRole("article").first();

    await expect(linked).toBeFocused();
    await expectWhole(linked);
    await expectWhole(page.locator("mark").filter({ hasText: "under 8" }));

    const shown = await scrolled(page);

    // The document is there at once this time.
    await page.getByRole("link", { name: /^Inbox/u }).click();
    await page
      .getByRole("link", { name: "Customer portal brief" })
      .first()
      .click();
    await expect(linked).toBeFocused();
    // The same place, within five pixels: rounding can add one.
    await expect
      .poll(async () => scrolled(page))
      .toStrictEqual(shown.map((top) => expect.closeTo(top, -1)));
  });

  test("a comment without a mark shows from the top of the text", async ({
    page,
  }) => {
    await page.goto(`${brief}?${asContributor}`);

    const card = thread(page, goal);

    // A resolved thread has no mark.
    await card.getByRole("button", { name: "Resolve thread" }).click();
    await expect(card).toContainText("Resolved by Rui Barros");
    await page.getByRole("link", { name: /^Inbox/u }).click();

    const link = page.getByRole("link", { name: "Customer portal brief" });

    await expect(link.first()).toBeVisible();
    await page.mouse.move(500, 300);
    await page.mouse.wheel(0, 100);
    await expect(page.locator("html")).not.toHaveJSProperty("scrollTop", 0);
    await link.first().click();
    await expect(card.getByRole("article").first()).toBeFocused();
    await expectWhole(card.getByRole("article").first());
    await expect(page.locator("html")).toHaveJSProperty("scrollTop", 0);

    // Its mark comes back later, and moves nothing.
    const shown = await scrolled(page);

    await card.getByRole("button", { name: "Reopen thread" }).click();
    await expect(
      page.locator("mark").filter({ hasText: "under 8" }),
    ).toHaveCount(1);
    expect(await scrolled(page)).toStrictEqual(shown);
  });

  test("the comments scroll by keyboard", async ({ page }) => {
    await page.goto(`${brief}?${asContributor}`);
    await expect(thread(page, goal)).toBeVisible();
    await page.getByRole("button", { name: /^Comments/u }).focus();
    await page.keyboard.press("End");
    await expectWhole(page.getByRole("textbox", { name: "Add a comment" }));
    expect((await scrolled(page))[0]).toBe(0);
  });
});

test.describe("document sidebar", () => {
  test.use({ viewport: { width: 1810, height: 900 } });

  const sidebar = (page: Page) =>
    page.getByRole("region", { name: "Comments" });

  const divider = (page: Page) =>
    page.getByRole("separator", { name: "Resize document sidebar" });

  test("keeps prose readable beside wide blocks inside a list item", async ({
    page,
  }) => {
    const prose =
      "List prose should stay readable even when its example needs the whole pane.";

    await page.goto(`${brief}?${asContributor}`);
    await page.getByRole("button", { name: "Edit document" }).click();
    await page
      .getByRole("textbox", { name: "Markdown content" })
      .fill([`- ${prose}`, "  ```text", "  An example", "  ```"].join("\n"));
    await page.getByRole("button", { name: "Publish revision" }).click();
    await page.getByRole("button", { name: "Hide sidebar" }).click();

    const item = page
      .getByRole("article", { name: "Customer portal brief" })
      .getByRole("listitem");

    const text = await item.getByText(prose, { exact: true }).boundingBox();

    const code = await item
      .getByRole("group", { name: "Code block" })
      .boundingBox();

    if (!text || !code) throw new Error("List item blocks have no boxes");
    expect(code.width).toBeGreaterThan(text.width * 2);
  });

  test("resizes the sidebar by pointer and keyboard and restores the width after stacking", async ({
    page,
  }) => {
    await page.goto(`${brief}?${asContributor}`);
    const handle = divider(page);
    await expect(handle).toHaveAttribute("aria-controls", "document-sidebar");
    await expect(handle).toBeVisible();
    const width = Number(await handle.getAttribute("aria-valuenow"));
    expect(width).toBeGreaterThan(500);

    const start = await handle.boundingBox();

    if (!start) throw new Error("Resize handle has no box");
    const x = start.x + start.width / 2;
    const y = start.y + start.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 64, y, { steps: 4 });
    await page.mouse.up();
    await expect(handle).toHaveAttribute("aria-valuenow", String(width + 64));

    await handle.press("ArrowRight");
    const adjusted = String(width + 48);
    await expect(handle).toHaveAttribute("aria-valuenow", adjusted);
    await page.reload();
    await expect(handle).toHaveAttribute("aria-valuenow", adjusted);

    await handle.focus();
    await expect(handle).toBeFocused();
    await page.setViewportSize({ width: 800, height: 720 });
    await expect(handle).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Hide sidebar" }),
    ).toBeFocused();
    const text = page.getByRole("article", { name: "Customer portal brief" });
    const textBox = await text.boundingBox();
    const commentBox = await sidebar(page).boundingBox();

    if (!textBox || !commentBox)
      throw new Error("Document panes have no boxes");
    expect(commentBox.y).toBeGreaterThan(textBox.y + textBox.height);
    expect(await sideways(page)).toBe(0);

    await page.setViewportSize({ width: 1810, height: 900 });
    await expect(handle).toHaveAttribute("aria-valuenow", adjusted);
    await handle.press("Enter");
    await expect(handle).toHaveAttribute("aria-valuenow", String(width));

    const comment = page.getByRole("textbox", { name: "Add a comment" });
    await comment.focus();
    await page.setViewportSize({ width: 800, height: 720 });
    await expect(handle).toHaveCount(0);
    await expect(comment).toBeFocused();
  });

  test("keeps drafts when the sidebar is hidden and opens it from a passage or a comment link", async ({
    page,
  }) => {
    await page.goto(`${brief}?${asContributor}`);
    const hide = page.getByRole("button", { name: "Hide sidebar" });
    const show = page.getByRole("button", { name: "Show sidebar" });
    const box = page.getByRole("textbox", { name: "Add a comment" });
    const text = page.getByRole("article", { name: "Customer portal brief" });
    await box.fill("An unfinished thought");
    await page.getByRole("button", { name: "Details" }).click();
    await hide.click();
    await expect(divider(page)).toHaveCount(0);
    await show.click();
    await expect(page.getByRole("button", { name: "Details" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await page.getByRole("button", { name: /^Comments/u }).click();
    await expect(box).toHaveValue("An unfinished thought");

    const split = await text.boundingBox();
    await hide.click();
    const full = await text.boundingBox();

    if (!split || !full) throw new Error("Document text has no box");
    expect(full.width - split.width).toBeGreaterThan(500);

    const prose = await text
      .getByText("The portal shows customers")
      .boundingBox();

    const table = await text.getByRole("table").boundingBox();

    if (!prose || !table) throw new Error("Document blocks have no boxes");
    expect(table.width).toBeGreaterThan(prose.width * 2);

    await selectWord(page);
    await offer(page).click();
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("An unfinished thought");
    await expect(sidebar(page)).toContainText("“The”");

    await hide.click();
    await page.getByRole("link", { name: /^Inbox/u }).click();
    await page
      .getByRole("link", { name: "Customer portal brief" })
      .first()
      .click();
    await expect(
      thread(page, "Is it a goal or a hope?").getByRole("article").first(),
    ).toBeFocused();
    await expect(box).toHaveValue("An unfinished thought");

    await hide.click();
    await page.goBack();
    await expect(
      page.getByRole("heading", { name: "Inbox", exact: true }),
    ).toBeVisible();
    await page.goForward();
    await expect(
      thread(page, "Is it a goal or a hope?").getByRole("article").first(),
    ).toBeFocused();
    await hide.click();
    await page.getByRole("button", { name: "Edit document" }).click();
    await expect(
      page.getByRole("textbox", { name: "Markdown content" }),
    ).toBeVisible();
    await expect(sidebar(page)).toBeHidden();
    await show.click();
    await expect(box).toHaveValue("An unfinished thought");
    await expect(
      thread(page, "Is it a goal or a hope?").getByRole("article").first(),
    ).not.toBeFocused();
  });
});

test.describe("on the narrowest phone", () => {
  test.use({
    hasTouch: true,
    isMobile: true,
    viewport: { width: 320, height: 640 },
  });

  test("the comments fit, and take one by touch", async ({ page }) => {
    await page.goto(`${brief}?${asContributor}`);
    await expect(thread(page, "Is it a goal or a hope?")).toBeVisible();
    expect(await sideways(page)).toBe(0);

    await selectWord(page);
    await offer(page).tap();

    const box = page.getByRole("textbox", { name: "Add a comment" });

    await expect(box).toBeFocused();
    await expectBelowTopBar(box);
    await box.fill("Which one? ".repeat(20) + "x".repeat(200));
    await page.getByRole("button", { name: "Comment", exact: true }).tap();
    await expect(thread(page, "Which one?")).toContainText("“The”");
    expect(await sideways(page)).toBe(0);

    await page.getByRole("button", { name: "Edit document" }).tap();
    await expectBelowTopBar(page.getByRole("textbox", { name: "Title" }));
    expect(await sideways(page)).toBe(0);
  });
});
