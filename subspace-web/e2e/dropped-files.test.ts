/**
 * Files dropped on an issue, sent through the browser's own drag input: the
 * browser opens a file in a new tab when the page leaves its drop alone.
 */
import { writeFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import type { Locator, Page } from "@playwright/test";

const asAdmin = "?as=admin&latency=0";

/** Fails the first read of an issue's files and the two automatic retries. */
function listFails(key: string) {
  return `&fail=503:/issues/${key}/attachments`.repeat(3);
}

async function openIssue(page: Page, key: string, query = "") {
  await page.goto(`/issues/${key}${asAdmin}${query}`);
  await expect(
    page.getByRole("heading", { level: 1, name: key }),
  ).toBeVisible();
}

function filesOf(page: Page) {
  return page.getByRole("list", { name: "Attachments" });
}

async function middleOf(target: Locator) {
  await target.scrollIntoViewIfNeeded();

  const box = await target.boundingBox();

  if (box === null) throw new Error("Nothing to drop the file on.");

  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/**
 * Drops a small file on the middle of an element, whatever covers it. Give
 * several to drag it over them first, and `address` for a picture dragged
 * from a page, which the browser gives both ways.
 */
async function dropFile(
  page: Page,
  name: string,
  targets: Locator | readonly Locator[],
  address?: string,
) {
  const path = test.info().outputPath(name);

  await writeFile(path, "# Dropped\n");

  const data = {
    items: ["text/uri-list", "text/plain"].flatMap((mimeType) =>
      address === undefined ? [] : [{ mimeType, data: address }],
    ),
    files: [path],
    dragOperationsMask: 1,
  };

  const session = await page.context().newCDPSession(page);
  let at = { x: 0, y: 0 };
  let type: "dragEnter" | "dragOver" = "dragEnter";

  for (const target of [targets].flat()) {
    at = await middleOf(target);
    await session.send("Input.dispatchDragEvent", { type, ...at, data });
    type = "dragOver";
    await session.send("Input.dispatchDragEvent", { type, ...at, data });
  }

  await session.send("Input.dispatchDragEvent", { type: "drop", ...at, data });
  await session.detach();
}

/** A file dropped where files belong is added, and no other file was. */
async function expectOnlyNextFileAdded(page: Page, refused: string) {
  const panel = page.getByRole("region", { name: /^Attachments/u });

  await dropFile(
    page,
    "taken.md",
    page.getByRole("button", { name: "Add files" }),
  );
  await expect(
    panel.getByRole("button", { name: /^taken\.md/u }),
  ).toBeVisible();
  await expect(page.getByText(refused)).toHaveCount(0);
  expect(page.context().pages()).toHaveLength(1);
}

test.describe("files dropped on an issue", () => {
  test("refuses one beside the Add row, keeps unsaved text and takes the next", async ({
    page,
  }) => {
    await openIssue(page, "PLAT-4");

    const comment = page.getByRole("textbox", { name: "Add a comment" });

    await comment.fill("Not sent yet");
    await dropFile(page, "beside.md", comment);
    await expectOnlyNextFileAdded(page, "beside.md");
    await expect(comment).toHaveText("Not sent yet");
  });

  test("leaves the address of a picture dropped on a comment", async ({
    page,
  }) => {
    await openIssue(page, "PLAT-4");

    const comment = page.getByRole("textbox", { name: "Add a comment" });
    const address = "https://example.com/picture.png";

    await dropFile(page, "dropped.png", comment, address);
    await expect(comment).toContainText(address);
    await expectOnlyNextFileAdded(page, "dropped.png");
  });

  for (const { way, over } of [
    { way: "straight on", over: [] },
    { way: "over the viewer on", over: ["Close"] },
  ])
    test(`refuses one dragged ${way} a Word document`, async ({ page }) => {
      await openIssue(page, "PLAT-31");
      await filesOf(page)
        .getByRole("button", { name: /^project-brief\.docx/u })
        .first()
        .click();

      const viewer = page.getByRole("dialog");
      const frame = viewer.locator("iframe");

      await expect(
        frame.contentFrame().getByText("Project brief"),
      ).toBeVisible();
      await dropFile(page, "covered.md", [
        ...over.map((name) => viewer.getByRole("button", { name })),
        frame,
      ]);
      await expect(
        frame.contentFrame().getByText("Project brief"),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await expectOnlyNextFileAdded(page, "covered.md");
    });

  for (const { cover, role, opener } of [
    {
      cover: "a confirmation",
      role: "alertdialog",
      opener: (page: Page) =>
        page
          .getByRole("region", { name: "Evidence" })
          .getByRole("button", { name: "Remove", exact: true }),
    },
    {
      cover: "the file viewer",
      role: "dialog",
      opener: (page: Page) => filesOf(page).getByRole("button"),
    },
    {
      cover: "the Edit drawer",
      role: "dialog",
      opener: (page: Page) =>
        page.getByRole("button", { name: "Edit", exact: true }),
    },
  ] as const)
    test(`refuses one while ${cover} is open`, async ({ page }) => {
      await openIssue(page, "PLAT-31");
      await opener(page).first().click();

      const dialog = page.getByRole(role);

      await expect(dialog).toBeVisible();
      await dropFile(page, "covered.md", dialog);
      await expect(dialog).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expectOnlyNextFileAdded(page, "covered.md");
    });
});

test.describe("Retry on an issue's files by keyboard", () => {
  test("leaves the focus on the heading above the files", async ({ page }) => {
    await openIssue(page, "PLAT-31", listFails("PLAT-31"));

    const panel = page.getByRole("region", { name: /^Attachments/u });

    await panel.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(filesOf(page)).toBeVisible();
    await expect(
      panel.getByRole("heading", { name: /^Attachments/u }),
    ).toBeFocused();
  });

  test("leaves the focus on Add files when there are none", async ({
    page,
  }) => {
    await openIssue(page, "PLAT-4", listFails("PLAT-4"));

    await page.getByRole("button", { name: "Retry" }).press("Enter");
    await expect(page.getByRole("button", { name: "Add files" })).toBeFocused();
  });
});
