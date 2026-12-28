import { expect, test } from "@playwright/test";

import {
  expectBelowTopBar,
  expectNoViolations,
  expectTheme,
  sideways,
} from "./helpers.ts";

import type { Page } from "@playwright/test";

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

test("the editor shows when it opens from a link to a comment", async ({
  page,
}) => {
  await page.goto(
    `${brief}?${asContributor}#comment-00000000-0000-4000-8000-000000009304`,
  );
  await expect(
    thread(page, "I send this page to everyone").getByRole("article"),
  ).toBeFocused();
  await page.getByRole("button", { name: "Edit document" }).click();
  await expectBelowTopBar(page.getByRole("textbox", { name: "Title" }));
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
