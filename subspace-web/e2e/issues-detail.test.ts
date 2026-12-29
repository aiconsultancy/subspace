import { expect, test } from "@playwright/test";

import {
  expectBelowTopBar,
  expectNoViolations,
  pastePicture,
} from "./helpers.ts";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";
const title = "Stream issue changes to the web app over server-sent events";

async function openIssue(page: Page, key = "PLAT-31", query = asAdmin) {
  await page.goto(`/issues/${key}${query}`);
  await expect(
    page.getByRole("heading", { level: 1, name: key }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Activity" }).getByRole("list").first(),
  ).toBeVisible();
}

/** Where an element is on the screen. */
async function edges(locator: Locator) {
  return locator.evaluate((element) => {
    const { left, right, top } = element.getBoundingClientRect();

    return { left, right, top };
  });
}

/** The comments header's parts and the comment box, for their positions. */
async function commentsHeader(page: Page) {
  const activity = page.getByRole("region", { name: "Activity" });

  return {
    heading: await edges(activity.getByRole("heading", { name: "Comments" })),
    whose: await edges(activity.getByRole("group", { name: "Whose comments" })),
    order: await edges(activity.getByRole("group", { name: "Comment order" })),
    box: await edges(activity.getByRole("textbox", { name: "Add a comment" })),
  };
}

function properties(page: Page) {
  return page.getByRole("complementary", { name: "Properties" });
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`the issue page in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await openIssue(page);
      await expect(page.getByRole("heading", { name: title })).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations for a tracker and for a viewer", async ({
      page,
    }) => {
      await openIssue(page, "PLAT-1");
      await expectNoViolations(page);

      await openIssue(page, "PLAT-31", "?as=viewer&latency=0");
      await expect(page.getByText("You can view Platform API.")).toBeVisible();
      await expectNoViolations(page);
    });

    test("fits the Add row on a small phone, without violations", async ({
      page,
    }) => {
      await page.setViewportSize({ width: 320, height: 640 });
      await openIssue(page, "PLAT-5");

      const row = page.getByRole("group", { name: "Add to this issue" });

      await expect(row.getByRole("button")).toHaveText([
        "Add description",
        "Add evidence",
        "Add files",
        "Show removed files",
      ]);
      await expect(
        page.getByRole("region", { name: /^(?:Evidence|Attachments)/u }),
      ).toHaveCount(0);
      await expectNoViolations(page);

      const overflow = await page
        .locator("html")
        .evaluate((root) => root.scrollWidth - root.clientWidth);

      expect(overflow).toBe(0);
    });

    test("has no violations while a property and the drawer are open", async ({
      page,
    }) => {
      await openIssue(page);
      await properties(page)
        .getByRole("button", { name: "Edit labels" })
        .click();
      await expect(
        properties(page).getByRole("button", { name: "Close labels" }),
      ).toBeVisible();
      await expectNoViolations(page);

      await properties(page)
        .getByRole("button", { name: "Close labels" })
        .click();
      await page
        .getByRole("button", { name: "Edit", exact: true })
        .first()
        .click();
      await expect(
        page.getByRole("dialog", { name: "Edit issue" }),
      ).toBeVisible();
      await expectNoViolations(page);
    });

    test("adds, views, edits and removes evidence by keyboard", async ({
      page,
    }) => {
      test.setTimeout(60_000);
      await openIssue(page);

      const evidence = page.getByRole("region", { name: /^Evidence/u });
      const add = evidence.getByRole("button", { name: "Add evidence" });

      await expect(
        evidence.getByRole("article").first().locator(".."),
      ).toHaveCSS("border-top-width", "1px");
      await add.focus();
      await page.keyboard.press("Enter");

      const form = evidence.getByRole("form", { name: "Add evidence" });
      const title = form.getByRole("textbox", { name: "What does it show?" });
      const pull = form.getByRole("combobox", { name: "Pull request" });
      const commit = form.getByRole("textbox", { name: "Commit" });
      const cancel = form.getByRole("button", { name: "Cancel" });
      const submit = form.getByRole("button", { name: "Add evidence" });

      await expect(title).toBeFocused();
      await expect(
        pull.getByRole("option", { name: "marsh/tracker#42 · merged" }),
      ).toBeAttached();
      await expect(commit).toHaveCSS("width", "120px");

      const [pullBox, commitBox, cancelBox, submitBox] = await Promise.all(
        [pull, commit, cancel, submit].map((control) => control.boundingBox()),
      );

      if (!pullBox || !commitBox || !cancelBox || !submitBox)
        throw new Error("Missing evidence footer controls.");

      expect(pullBox.y).toBeCloseTo(commitBox.y, 0);
      expect(cancelBox.y).toBeCloseTo(commitBox.y, 0);
      expect(submitBox.y).toBeCloseTo(commitBox.y, 0);
      expect(pullBox.x).toBeLessThan(commitBox.x);
      expect(commitBox.x).toBeLessThan(cancelBox.x);
      expect(cancelBox.x).toBeLessThan(submitBox.x);

      const viewport = page.viewportSize();

      if (viewport === null) throw new Error("Missing viewport size.");

      await page.setViewportSize({ width: 390, height: viewport.height });

      const [narrowPull, narrowSubmit] = await Promise.all([
        pull.boundingBox(),
        submit.boundingBox(),
      ]);

      if (!narrowPull || !narrowSubmit)
        throw new Error("Missing narrow evidence footer controls.");

      expect(narrowSubmit.y).toBeGreaterThan(narrowPull.y);
      expect(narrowSubmit.x + narrowSubmit.width).toBeLessThanOrEqual(390);
      await page.setViewportSize(viewport);

      await page.keyboard.type("Keyboard verification");
      await page.keyboard.press("Tab");
      await expect(form.getByRole("textbox", { name: "Notes" })).toBeFocused();
      await page.keyboard.type("Verified in **this theme**.");
      await pull.selectOption({ label: "Paste a URL" });
      await form
        .getByRole("textbox", { name: "Pull request URL" })
        .fill("https://example.com/marsh/tracker/pull/57");
      await commit.fill("abc1234");

      const image = Buffer.from(
        "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
        "base64",
      );

      await form.getByLabel("Add screenshots").setInputFiles([
        { name: "keyboard-first.gif", mimeType: "image/gif", buffer: image },
        { name: "keyboard-second.gif", mimeType: "image/gif", buffer: image },
      ]);
      await expectNoViolations(page);
      await submit.focus();
      await page.keyboard.press("Enter");

      const added = evidence.getByRole("article", {
        name: "Keyboard verification",
      });

      const first = added.getByRole("button", {
        name: /^keyboard-first\.gif/u,
      });

      const second = added.getByRole("button", {
        name: /^keyboard-second\.gif/u,
      });

      await expect(first).toBeVisible();
      await expect(second).toBeVisible();
      await expect(
        added.getByRole("link", { name: "example.com/marsh/tracker/pull/57" }),
      ).toBeVisible();
      await expect(
        properties(page).getByRole("link", { name: "2 items" }),
      ).toBeVisible();
      await expect(
        page
          .getByRole("region", { name: /^Attachments/u })
          .getByRole("button", { name: /^keyboard-/u }),
      ).toHaveCount(0);

      const screenshots = added
        .getByRole("list", { name: "Screenshots" })
        .getByRole("button", { name: /^keyboard-/u });

      const opener = screenshots.first();
      const firstName = await opener.getAttribute("title");
      const nextName = await screenshots.last().getAttribute("title");

      if (firstName === null || nextName === null)
        throw new Error("Missing screenshot titles.");

      await opener.focus();
      await page.keyboard.press("Enter");
      const viewer = page.getByRole("dialog", { name: firstName });

      await expect(viewer.getByRole("img", { name: firstName })).toBeVisible();
      await page.keyboard.press("ArrowRight");
      await expect(page.getByRole("dialog", { name: nextName })).toBeVisible();
      await expect(
        page.getByRole("dialog").getByRole("button", { name: "Next" }),
      ).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(opener).toBeFocused();

      await added
        .getByRole("button", { name: "Remove keyboard-first.gif" })
        .focus();
      await page.keyboard.press("Enter");

      const removeScreenshot = page.getByRole("alertdialog", {
        name: "Remove screenshot?",
      });

      await expect(removeScreenshot).toBeVisible();
      await expect(
        removeScreenshot.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await expect(first).toHaveCount(0);
      await expect(removeScreenshot).toBeHidden();

      await expect(
        added.getByRole("button", { name: "Remove keyboard-second.gif" }),
      ).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(removeScreenshot).toBeVisible();
      await expect(
        removeScreenshot.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await expect(second).toHaveCount(0);
      await expect(removeScreenshot).toBeHidden();
      await expect(added.getByRole("button", { name: "Edit" })).toBeFocused();
      await page.keyboard.press("Enter");
      const edit = added.getByRole("form", { name: "Edit evidence" });

      const editTitle = edit.getByRole("textbox", {
        name: "What does it show?",
      });

      await expect(editTitle).toBeFocused();
      await editTitle.fill("Verified by keyboard");
      await edit.getByRole("button", { name: "Save" }).focus();
      await page.keyboard.press("Enter");

      const edited = evidence.getByRole("article", {
        name: "Verified by keyboard",
      });

      const removeEntry = edited.getByRole("button", {
        name: "Remove",
        exact: true,
      });

      await expect(edit).toBeHidden();
      await expect(removeEntry).toBeEnabled();
      await removeEntry.focus();
      await page.keyboard.press("Enter");

      const confirm = page.getByRole("alertdialog", {
        name: "Remove evidence?",
      });

      await expect(confirm).toBeVisible();
      await expect(
        confirm.getByRole("button", { name: "Cancel" }),
      ).toBeFocused();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await expect(edited).toHaveCount(0);
      await expect(confirm).toBeHidden();
      // Focus moves to the remaining entry's heading.
      await expect(
        evidence
          .getByRole("article", { name: "Live updates reach the issue page" })
          .getByRole("heading"),
      ).toBeFocused();
      await expect(
        properties(page).getByRole("link", { name: "1 item" }),
      ).toBeVisible();
    });

    test("has no violations when the issue isn't available", async ({
      page,
    }) => {
      await page.goto(`/issues/PLAT-999${asAdmin}`);
      await expect(
        page.getByRole("heading", { name: "Issue not found" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("the issue page by keyboard", () => {
  test("edits a property with F2, saves the selection and closes with Escape", async ({
    page,
  }) => {
    await openIssue(page);

    const pencil = properties(page).getByRole("button", {
      name: "Edit priority",
    });

    await pencil.focus();
    await page.keyboard.press("F2");

    const select = properties(page).getByRole("combobox", { name: "Priority" });

    await expect(select).toBeFocused();
    await page.keyboard.press("l");
    await expect(pencil).toBeFocused();
    await expect(properties(page)).toContainText("Low");

    await page.keyboard.press("F2");
    await expect(select).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(pencil).toBeFocused();
  });

  test("types a due date before committing with Enter", async ({ page }) => {
    await openIssue(page);
    const panel = properties(page);
    const edit = panel.getByRole("button", { name: "Edit due date" });
    await edit.click();
    const date = panel.getByLabel("Due date", { exact: true });
    await expect(date).toBeFocused();
    await page.keyboard.type("03032028");
    await expect(date).toHaveValue("2028-03-03");
    await page.keyboard.press("Enter");
    await expect(edit).toBeFocused();
    await expect(panel).toContainText("3 Mar 2028");
  });

  test("keeps an incomplete date and saves a finished date on blur", async ({
    page,
  }) => {
    await openIssue(page);
    const panel = properties(page);
    const edit = panel.getByRole("button", { name: "Edit due date" });
    await edit.click();
    const date = panel.getByLabel("Due date", { exact: true });
    await expect(date).toBeFocused();
    await page.keyboard.press("Delete");
    await page.keyboard.press("Enter");
    await expect(date).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toContainText("12 Dec 2026");
    await edit.click();
    await page.keyboard.type("04042029");
    await expect(date).toHaveValue("2029-04-04");
    await date.blur();
    await expect(panel).toContainText("4 Apr 2029");
  });

  test("saves only the last date from non-keyboard input", async ({ page }) => {
    await openIssue(page);
    const panel = properties(page);
    const edit = panel.getByRole("button", { name: "Edit due date" });
    await edit.click();
    const date = panel.getByLabel("Due date", { exact: true });
    await date.fill("2027-04-04");
    await date.fill("2028-05-05");
    await expect(date).toBeFocused();
    await date.blur();
    await expect(panel).toContainText("5 May 2028");
  });

  test("previews dates in the native picker and saves the accepted date without blur", async ({
    page,
  }) => {
    await openIssue(page);
    const panel = properties(page);
    const edit = panel.getByRole("button", { name: "Edit due date" });
    await edit.click();
    const date = panel.getByLabel("Due date", { exact: true });
    await expect(date).toBeFocused();
    await date.evaluate((input: { showPicker: () => void }) => {
      input.showPicker();
    });
    await page.keyboard.press("ArrowDown");
    await expect(date).toHaveValue("2026-12-19");
    await page.keyboard.press("ArrowDown");
    await expect(date).toHaveValue("2026-12-26");
    await page.keyboard.press("Enter");
    await expect(edit).toBeFocused();
    await expect(panel).toContainText("26 Dec 2026");
  });

  test("opens the Edit drawer on the title and closes it with Escape", async ({
    page,
  }) => {
    await openIssue(page);

    const edit = page
      .getByRole("button", { name: "Edit", exact: true })
      .first();

    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("textbox", { name: "Title" })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Edit issue" })).toBeHidden();
    await expect(edit).toBeFocused();
  });

  test("adds a description and evidence from the Add row by keyboard", async ({
    page,
  }) => {
    await openIssue(page, "PLAT-5");

    const row = page.getByRole("group", { name: "Add to this issue" });
    const describe = row.getByRole("button", { name: "Add description" });
    const prove = row.getByRole("button", { name: "Add evidence" });
    const drawer = page.getByRole("dialog", { name: "Edit issue" });

    await describe.focus();
    await page.keyboard.press("Enter");
    await expect(
      drawer.getByRole("textbox", { name: "Description" }),
    ).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(describe).toBeFocused();

    await page.keyboard.press("Tab");
    await expect(prove).toBeFocused();
    await page.keyboard.press("Enter");

    const form = page.getByRole("form", { name: "Add evidence" });

    await expect(
      form.getByRole("textbox", { name: "What does it show?" }),
    ).toBeFocused();
    await form.getByRole("button", { name: "Cancel" }).press("Enter");
    await expect(form).toHaveCount(0);
    await expect(prove).toBeFocused();
  });

  test("keeps the buttons that leave the Add row on a small screen", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 400 });
    await openIssue(page, "PLAT-5");

    const row = page.getByRole("group", { name: "Add to this issue" });
    const files = page.getByRole("region", { name: "Attachments" });
    const hide = files.getByRole("button", { name: "Hide removed files" });

    await row
      .getByRole("button", { name: "Show removed files" })
      .press("Enter");
    await expect(hide).toBeFocused();
    await expect(hide).toBeInViewport({ ratio: 1 });
    await hide.press("Enter");

    const chooser = page.waitForEvent("filechooser");

    await row.getByRole("button", { name: "Add files" }).press("Enter");
    await (
      await chooser
    ).setFiles({
      name: "archive.zip",
      mimeType: "application/zip",
      buffer: Buffer.from("PK"),
    });

    const add = files.getByRole("button", { name: "Add files" });

    await expect(add).toBeFocused();
    await expect(add).toBeInViewport({ ratio: 1 });
  });

  for (const { how, size, name, add } of [
    {
      how: "chosen",
      size: { width: 320, height: 568 },
      name: "notes.md",
      add: async (page: Page, fileName: string) =>
        page.getByLabel("Add files").setInputFiles({
          name: fileName,
          mimeType: "text/markdown",
          buffer: Buffer.from("# Notes\n"),
        }),
    },
    {
      how: "pasted",
      size: { width: 1440, height: 600 },
      name: "design.png",
      add: pastePicture,
    },
  ])
    test(`keeps Add files in view under the tile of a ${how} file`, async ({
      page,
    }) => {
      await page.setViewportSize(size);
      await openIssue(page, "PLAT-5");

      const row = page.getByRole("group", { name: "Add to this issue" });
      const files = page.getByRole("region", { name: /^Attachments/u });

      await row.getByRole("button", { name: "Add files" }).focus();
      await add(page, name);
      await expect(
        files.getByRole("list", { name: "Attachments" }),
      ).toContainText(name);
      await expect(files.getByRole("progressbar")).toHaveCount(0);

      const button = files.getByRole("button", { name: "Add files" });

      await expect(button).toBeFocused();
      await expect(button).toBeInViewport({ ratio: 1 });
    });

  test("follows a link to evidence down the page", async ({ page }) => {
    await openIssue(page, "PLAT-31", `${asAdmin}#issue-evidence`);
    await expectBelowTopBar(page.getByRole("heading", { name: /^Evidence/u }));
  });

  test("follows a link to evidence to the Add row when there is none", async ({
    page,
  }) => {
    // The row is below the fold here, so only the link brings it into view.
    await page.setViewportSize({ width: 320, height: 568 });
    await openIssue(page, "PLAT-5", `${asAdmin}#issue-evidence`);

    const row = page.getByRole("group", { name: "Add to this issue" });

    await expect(row).toHaveAttribute("id", "issue-evidence");
    await expectBelowTopBar(row.getByRole("button", { name: "Add evidence" }));
  });

  test("ticks a to-do and posts a comment", async ({ page }) => {
    await openIssue(page);

    const todo = page.getByRole("checkbox", { name: "Write the runbook" });

    await todo.focus();
    await page.keyboard.press("Space");
    await expect(todo).toBeChecked();

    await page.getByRole("textbox", { name: "Add a comment" }).fill("On it.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(page.getByText("On it.", { exact: true })).toBeVisible();
  });
});

test.describe("comments on the issue page by keyboard", () => {
  test("edits an own comment in place, its actions out of the way", async ({
    page,
  }) => {
    await openIssue(page);

    const comment = page
      .getByRole("article")
      .filter({ hasText: "Proxies buffer responses" });

    await comment.getByRole("button", { name: "Edit", exact: true }).focus();
    await page.keyboard.press("Enter");

    const box = page.getByRole("textbox", { name: "Edit comment" });

    await expect(box).toBeFocused();
    await expect(
      comment.getByRole("button", { name: "Resolve thread" }),
    ).toHaveCount(0);

    await page.keyboard.press("End");
    await page.keyboard.type(" Nginx too.");
    await comment.getByRole("button", { name: "Save" }).focus();
    await page.keyboard.press("Enter");

    await expect(box).toHaveCount(0);
    await expect(comment).toContainText("Nginx too.");
  });

  test("opens on all comments and filters by people", async ({ page }) => {
    await openIssue(page);

    const activity = page.getByRole("region", { name: "Activity" });
    const whose = activity.getByRole("group", { name: "Whose comments" });
    const agentNote = activity.getByText(/sends a keepalive/u);

    await expect(agentNote).toBeVisible();
    await whose.getByRole("button", { name: /^People/u }).press("Enter");
    await expect(
      whose.getByRole("button", { name: /^People/u }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(agentNote).toHaveCount(0);

    await whose.getByRole("button", { name: /^All/u }).focus();
    await page.keyboard.press("Enter");
    await expect(agentNote).toBeVisible();
  });

  test("a tracker without comments says so", async ({ page }) => {
    await openIssue(page, "PLAT-1");

    const activity = page.getByRole("region", { name: "Activity" });

    await expect(activity.getByText("No comments yet.")).toBeVisible();
    await expect(
      activity.getByRole("group", { name: "Whose comments" }),
    ).toHaveText("All0People0Agents0");
  });
});

test.describe("comment order on the issue page", () => {
  test("opens newest first, switches to oldest and keeps it after a reload", async ({
    page,
  }) => {
    await openIssue(page);

    const activity = page.getByRole("region", { name: "Activity" });
    const order = activity.getByRole("group", { name: "Comment order" });
    const newest = order.getByRole("button", { name: "Newest first" });
    const oldest = order.getByRole("button", { name: "Oldest first" });
    const firstComment = activity.getByRole("article").first();

    await expect(newest).toHaveAttribute("aria-pressed", "true");
    await expect(firstComment).toContainText("Proxies buffer responses");

    await oldest.focus();
    await page.keyboard.press("Enter");
    await expect(oldest).toHaveAttribute("aria-pressed", "true");
    await expect(oldest).toBeFocused();
    await expect(firstComment).toContainText("Should the stream share");

    await page.reload();
    await expect(oldest).toHaveAttribute("aria-pressed", "true");
    await expect(firstComment).toContainText("Should the stream share");
    expect(
      await page.evaluate(() =>
        globalThis.localStorage.getItem("subspace.comments.order"),
      ),
    ).toBe("oldest");
  });

  test("puts the filter after the heading and the order at the right edge", async ({
    page,
  }) => {
    await openIssue(page);

    const { heading, whose, order, box } = await commentsHeader(page);

    expect(whose.left).toBeGreaterThan(heading.right);
    expect(whose.left - heading.right).toBeLessThan(16);
    expect(Math.abs(order.top - whose.top)).toBeLessThan(2);
    expect(Math.abs(order.right - box.right)).toBeLessThan(1);
  });

  test("puts the order on its own line at the right edge on a phone", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await openIssue(page);

    const { whose, order, box } = await commentsHeader(page);

    expect(order.top).toBeGreaterThan(whose.top + 10);
    expect(Math.abs(order.right - box.right)).toBeLessThan(1);
  });

  for (const [stored, label] of [
    ["newest", "Newest first"],
    ["oldest", "Oldest first"],
  ] as const)
    test(`never scrolls sideways on a phone, ${stored} first`, async ({
      page,
    }) => {
      await page.addInitScript((value) => {
        globalThis.localStorage.setItem("subspace.comments.order", value);
      }, stored);
      await page.setViewportSize({ width: 375, height: 812 });
      await openIssue(page);
      await expect(
        page
          .getByRole("group", { name: "Comment order" })
          .getByRole("button", { pressed: true }),
      ).toHaveText(label);

      const overflow = await page
        .locator("html")
        .evaluate((root) => root.scrollWidth - root.clientWidth);

      expect(overflow).toBe(0);
    });
});

test.describe("references and files on the issue page", () => {
  test("keys in the description are tiles with a hover card", async ({
    page,
  }) => {
    await openIssue(page);

    const description = page.getByRole("region", { name: "Description" });

    await expect(
      description.getByRole("link", { name: "PLAT-12" }),
    ).toHaveAttribute("href", "/issues/PLAT-12");
    await expect(
      description.getByRole("link", { name: "D-00042-PLAT" }),
    ).toHaveAttribute("href", "/decisions/D-00042-PLAT");
    await expect(
      description.getByRole("link", { name: "PLAT-DOC-4" }),
    ).toHaveAttribute("href", "/documents/PLAT-DOC-4");

    await description.getByRole("link", { name: "PLAT-12" }).hover();
    await expect(page.getByRole("tooltip")).toContainText(
      "Issue short-lived API tokens to agents",
    );
  });

  test("an attachment opens the file viewer and focus comes back", async ({
    page,
  }) => {
    await openIssue(page);

    const attachment = page
      .getByRole("list", { name: "Attachments" })
      .getByRole("button")
      .first();

    await attachment.click();
    await expect(page.getByRole("dialog")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(attachment).toBeFocused();
  });
});

test.describe("adding and removing files on the issue page", () => {
  test("adds picked files, says why one is refused, removes one and puts it back", async ({
    page,
  }) => {
    await openIssue(page, "PLAT-4");

    const panel = page.getByRole("region", { name: /^Attachments/u });

    await expect(page.getByRole("button", { name: "Add files" })).toBeVisible();
    await expect(panel).toHaveCount(0);
    await page.getByLabel("Add files").setInputFiles([
      {
        name: "notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("# Release notes\n"),
      },
      {
        name: "archive.zip",
        mimeType: "application/zip",
        buffer: Buffer.from("PK"),
      },
    ]);

    const tile = panel.getByRole("button", { name: /^notes\.md/u });

    await expect(tile).toBeVisible();
    await expect(
      panel.getByText(/^Issues take images, PDF, Word, Excel/u),
    ).toBeVisible();
    await expectNoViolations(page);

    await panel.getByRole("button", { name: "Remove notes.md" }).click();
    await expect(page.getByText("notes.md removed.")).toBeVisible();
    await expect(tile).toHaveCount(0);

    await page.getByRole("button", { name: "Undo" }).click();
    await expect(tile).toBeVisible();

    await tile.click();
    await expect(page.getByRole("dialog")).toContainText("Release notes");
  });
});

test.describe("references on the issue page by touch", () => {
  test.use({ hasTouch: true });

  test("a tap on a key opens the reference sheet", async ({ page }) => {
    await openIssue(page);
    await page
      .getByRole("region", { name: "Description" })
      .getByRole("link", { name: "PLAT-12" })
      .tap();

    const sheet = page.getByRole("dialog", {
      name: "Issue short-lived API tokens to agents",
    });

    await expect(sheet).toBeVisible();
    await expect(
      sheet.getByRole("link", { name: "Open PLAT-12" }),
    ).toBeVisible();
    await sheet.getByRole("button", { name: "Close" }).tap();
    await expect(sheet).toHaveCount(0);
  });
});

test("archives and restores a conversation entirely by keyboard", async ({
  page,
}) => {
  await openIssue(page);
  const panel = page.getByRole("region", { name: "Activity" });
  const heading = panel.getByRole("heading", { name: "Comments" });
  const archive = panel.getByRole("button", { name: "Archive thread" }).first();
  const archived = panel.getByRole("button", { name: "Archived" });

  await archive.focus();
  await page.keyboard.press("Enter");
  await expect(
    panel.getByRole("button", { name: /^People\s*1$/u }),
  ).toBeVisible();
  await expect(heading).toBeFocused();
  await archived.focus();
  await page.keyboard.press("Space");
  await expect(archived).toBeFocused();
  const restore = panel.getByRole("button", { name: "Restore thread" });

  await expect(restore).toBeVisible();
  await restore.focus();
  await page.keyboard.press("Enter");
  await expect(panel.getByText("No archived threads.")).toBeVisible();
  await expect(heading).toBeFocused();
  await panel.getByRole("button", { name: "Active" }).press("Enter");
  await expect(
    panel.getByRole("button", { name: /^People\s*2$/u }),
  ).toBeVisible();
});

test("keeps status replies visible and opens routine updates by keyboard", async ({
  page,
}) => {
  await openIssue(page, "PLAT-3");
  const panel = page.getByRole("region", { name: "Activity" });
  const status = panel.getByRole("region", { name: "Status threads" });
  await expect(status).toContainText("1 reply");
  await expect(status).toContainText("Needs attention · 1");
  const toggle = panel.getByRole("button", { name: /3 routine updates/u });

  const update = panel.getByText("Paused the test connection for one minute.", {
    exact: true,
  });

  await expect(update).toBeHidden();
  await toggle.press("Enter");
  await expect(update).toBeVisible();
  await toggle.press("Space");
  await expect(update).toBeHidden();
  await expect(toggle).toBeFocused();
  await expectNoViolations(page);
});
