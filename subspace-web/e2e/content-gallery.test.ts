import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

import type { Page } from "@playwright/test";

/**
 * The content components (reference tiles, Markdown, file tiles and the
 * file viewer) on their gallery page, against the mock API with the
 * sample keys, files and documents.
 */

const gallery = "/src/components/content/harness/index.html";
const asAdmin = "?as=admin&latency=0";
const textFileId = "00000000-0000-4000-8000-00000000f104";

async function openGallery(page: Page, query = asAdmin) {
  await page.goto(`${gallery}${query}`);
  await expect(
    page.getByRole("heading", { level: 1, name: "Content gallery" }),
  ).toBeVisible();
}

function attachments(page: Page) {
  return page.getByRole("list", { name: "Attachments" });
}

function tile(page: Page, name: string) {
  return attachments(page).getByRole("button", {
    name: new RegExp(`^${name.replaceAll(".", String.raw`\.`)},`, "u"),
  });
}

function viewer(page: Page) {
  return page.getByRole("dialog");
}

for (const theme of ["dark", "light"] as const) {
  test.describe(`content in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      // No fade-in, so colours are checked as they settle.
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("the gallery has no accessibility violations", async ({ page }) => {
      await openGallery(page);
      await expect(
        page.getByRole("link", { name: "PLAT-1" }).first(),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("a reference card has no violations", async ({ page }) => {
      await openGallery(page);
      await page.getByRole("link", { name: "PLAT-1" }).first().hover();
      await expect(page.getByRole("tooltip")).toContainText(
        "Sign-in loops after the token expires",
      );

      // The card is a tooltip on <body>, outside the page's landmarks by design.
      const results = await new AxeBuilder({ page })
        .disableRules(["region"])
        .analyze();

      expect(results.violations).toStrictEqual([]);
    });

    test("the image viewer has no violations", async ({ page }) => {
      await openGallery(page);
      await tile(page, "dashboard-mock-up.png").click();
      await expect(
        viewer(page).getByRole("region", { name: "dashboard-mock-up.png" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("the Excel viewer has no violations", async ({ page }) => {
      await openGallery(page);
      await tile(page, "budget.xlsx").click();
      await expect(
        viewer(page).getByRole("region", { name: "Budget cells" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("the Word viewer has no violations", async ({ page }) => {
      await openGallery(page);
      await tile(page, "project-brief.docx").click();

      await expect(
        page
          .frameLocator('iframe[title="project-brief.docx (Word document)"]')
          .getByText("Project brief"),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("a document in the viewer has no violations", async ({ page }) => {
      await openGallery(page);
      await page
        .getByRole("list", { name: "Documents" })
        .getByRole("button", { name: /^Platform API architecture,/u })
        .click();
      await expect(
        viewer(page).getByRole("article", {
          name: "Platform API architecture",
        }),
      ).toContainText("The API keeps its state in one database");

      await expectNoViolations(page);
    });
  });
}

test.describe("reference tiles", () => {
  test("keys resolve to tiles; unknown keys stay text", async ({ page }) => {
    await openGallery(page);

    const markdown = page.locator(".markdown").first();

    await expect(
      markdown.getByRole("link", { name: "PLAT-1" }),
    ).toHaveAttribute("href", /#\/issues\/PLAT-1$/u);
    await expect(
      markdown.getByRole("link", { name: "D-00001-PLAT" }),
    ).toHaveAttribute("href", /#\/decisions\/D-00001-PLAT$/u);
    await expect(
      markdown.getByRole("link", { name: "PLAT-DOC-1" }),
    ).toHaveAttribute("href", /#\/documents\/PLAT-DOC-1$/u);
    await expect(markdown.getByText("PLAT-999")).toBeVisible();
    await expect(markdown.getByRole("link", { name: "PLAT-999" })).toHaveCount(
      0,
    );
  });

  test("focus opens the card and Escape closes it, keeping focus", async ({
    page,
  }) => {
    await openGallery(page);

    const link = page.getByRole("link", { name: "D-00001-PLAT" }).first();

    await link.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    await expect(link).toBeFocused();

    const card = page.getByRole("tooltip");

    await expect(card).toContainText(
      "Keep sessions in the API, not the browser",
    );
    await expect(card).toContainText("Proposed by Perseus");
    await expect(link).toHaveAttribute("aria-describedby", "ui-ref-card");

    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(link).toBeFocused();
  });

  test("the hover card closes after the pointer leaves", async ({ page }) => {
    await openGallery(page);
    await page.getByRole("link", { name: "PLAT-2" }).first().hover();

    const card = page.getByRole("tooltip");

    await expect(card).toContainText("Tracker: 3 of 5 sub-issues done");
    await page.mouse.move(5, 5);
    await expect(card).toHaveCount(0);
  });

  test("the hover card stays when the pointer moves onto it", async ({
    page,
  }) => {
    await openGallery(page);
    await page.getByRole("link", { name: "PLAT-2" }).first().hover();

    const card = page.getByRole("tooltip");

    await expect(card).toContainText("Tracker: 3 of 5 sub-issues done");

    // One step, straight across the gap between the tile and the card.
    const box = await card.boundingBox();

    expect(box).not.toBeNull();
    await page.mouse.move(
      (box?.x ?? 0) + (box?.width ?? 0) / 2,
      (box?.y ?? 0) + (box?.height ?? 0) / 2,
    );
    await page.waitForTimeout(500);

    // Checked once, not retried: a card that closed and opened again for
    // whatever is under the pointer would pass a waiting check.
    expect(await card.isVisible()).toBe(true);
    expect(await card.textContent()).toContain(
      "Tracker: 3 of 5 sub-issues done",
    );
  });

  test("following a tile navigates and closes the card", async ({ page }) => {
    await openGallery(page);

    const link = page.getByRole("link", { name: "PLAT-1" }).first();

    await link.hover();
    await expect(page.getByRole("tooltip")).toBeVisible();
    await link.click();

    await expect(page.getByTestId("gallery-location")).toHaveText(
      "/issues/PLAT-1",
    );
    await expect(page.getByRole("tooltip")).toHaveCount(0);
  });
});

test.describe("reference tiles on touch", () => {
  test.use({ hasTouch: true });

  test("a tap opens the sheet; Tab stays in it and Escape returns focus", async ({
    page,
  }) => {
    await openGallery(page);

    const link = page.getByRole("link", { name: "PLAT-1" }).first();

    await link.tap();

    const sheet = page.getByRole("dialog", {
      name: "Sign-in loops after the token expires",
    });

    await expect(sheet).toBeVisible();
    await expect(page.getByTestId("gallery-location")).toHaveCount(0);

    const open = sheet.getByRole("link", { name: "Open PLAT-1" });
    const close = sheet.getByRole("button", { name: "Close" });

    await page.keyboard.press("Tab");
    await expect(open).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(open).toBeFocused();

    await expectNoViolations(page);

    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(link).toBeFocused();
  });
});

test.describe("the file viewer", () => {
  test("opens on a tile, moves with the arrows and returns focus", async ({
    page,
  }) => {
    await openGallery(page);

    const first = tile(page, "dashboard-mock-up.png");

    await first.focus();
    await page.keyboard.press("Enter");

    const dialog = viewer(page);

    await expect(dialog).toHaveAccessibleName("dashboard-mock-up.png");
    await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
    await expect(dialog.getByRole("banner")).toContainText("1 of 11");

    await page.keyboard.press("ArrowRight");
    await expect(dialog).toHaveAccessibleName("request-flow.svg");
    await expect(
      dialog.getByRole("region", { name: "request-flow.svg" }),
    ).toBeVisible();
    await expect(
      dialog
        .getByRole("navigation", { name: "All files in this list" })
        .getByRole("button", { name: "request-flow.svg, 2 of 11" }),
    ).toHaveAttribute("aria-current", "true");

    await page.keyboard.press("ArrowLeft");
    await expect(dialog).toHaveAccessibleName("dashboard-mock-up.png");
    await expect(
      dialog.getByRole("button", { name: "Previous" }),
    ).toBeDisabled();

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(first).toBeFocused();
  });

  test("lays out the header: thumbnail and title, then the tools, then Close", async ({
    page,
  }) => {
    await openGallery(page);
    await tile(page, "dashboard-mock-up.png").click();

    const dialog = viewer(page);
    const box = await dialog.boundingBox();
    const title = await dialog.getByRole("heading", { level: 2 }).boundingBox();

    const zoom = await dialog
      .getByRole("group", { name: "Zoom" })
      .boundingBox();

    const download = await dialog
      .getByRole("button", { name: "Download" })
      .boundingBox();

    const close = await dialog
      .getByRole("button", { name: "Close" })
      .boundingBox();

    if (!box || !title || !zoom || !download || !close)
      throw new Error("The header did not lay out.");

    expect(title.x).toBeGreaterThan(box.x);
    expect(zoom.x).toBeGreaterThan(title.x);
    expect(download.x).toBeGreaterThan(zoom.x);
    expect(close.x).toBeGreaterThan(download.x);
    expect(close.x + close.width).toBeLessThanOrEqual(box.x + box.width);
    // One row: the tools sit level with the title.
    expect(
      Math.abs(zoom.y + zoom.height / 2 - (close.y + close.height / 2)),
    ).toBeLessThan(4);
  });

  test("on a phone, the tools wrap under the title", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openGallery(page);
    await tile(page, "dashboard-mock-up.png").click();

    const dialog = viewer(page);
    const title = await dialog.getByRole("heading", { level: 2 }).boundingBox();

    const zoom = await dialog
      .getByRole("group", { name: "Zoom" })
      .boundingBox();

    const close = await dialog
      .getByRole("button", { name: "Close" })
      .boundingBox();

    if (!title || !zoom || !close)
      throw new Error("The header did not lay out.");

    expect(zoom.y).toBeGreaterThan(title.y + title.height - 1);
    expect(zoom.x).toBeGreaterThanOrEqual(0);
    expect(close.x).toBeGreaterThan(title.x);
    await expect(dialog.getByRole("button", { name: "Previous" })).toBeHidden();
  });

  test("a reference card inside the viewer shows above it", async ({
    page,
  }) => {
    await openGallery(page);
    await tile(page, "release-plan.md").click();

    const dialog = viewer(page);
    const key = dialog.getByRole("link", { name: "PLAT-1" });

    await key.hover();

    const card = dialog.locator("#ui-ref-card");

    await expect(card).toBeVisible();

    // A trial click fails when something else, such as the dialog, covers the card.
    await card.click({ trial: true, timeout: 2000 });

    await key.focus();
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);
    await expect(dialog).toBeVisible();
  });

  test("zooms images with the keys and the toolbar", async ({ page }) => {
    await openGallery(page);
    await tile(page, "dashboard-mock-up.png").click();

    const dialog = viewer(page);
    const zoomOut = dialog.getByRole("button", { name: "Zoom out" });

    await expect(zoomOut).toBeDisabled();
    await page.keyboard.press("+");

    const zoomed = dialog.getByRole("region", {
      name: /^dashboard-mock-up\.png at \d+%$/u,
    });

    await expect(zoomed).toBeFocused();
    await page.keyboard.press("0");
    await expect(
      dialog.getByRole("button", {
        name: "Fit. Show at actual size",
      }),
    ).toBeVisible();

    await dialog
      .getByRole("button", {
        name: "Fit. Show at actual size",
      })
      .click();
    await expect(
      dialog.getByRole("region", { name: "dashboard-mock-up.png at 100%" }),
    ).toBeVisible();
    await dialog.getByRole("button", { name: "Zoom in" }).click();
    await expect(
      dialog.getByRole("region", { name: "dashboard-mock-up.png at 150%" }),
    ).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Zoom in" })).toBeFocused();
  });

  test("shows PDF, text and the truncated note", async ({ page }) => {
    await openGallery(page);
    await tile(page, "service-review.pdf").click();

    const dialog = viewer(page);

    // Headless Chromium has no PDF viewer, so it gets the fallback card.
    await expect(
      dialog
        .locator('iframe[title="service-review.pdf (PDF)"]')
        .or(
          dialog.getByText(
            "This browser can't show PDFs inside a page. Download it to open it.",
          ),
        ),
    ).toBeVisible();

    await page.keyboard.press("ArrowRight");
    await expect(
      dialog.getByRole("region", { name: "deployment-notes.txt" }),
    ).toContainText("Drain the worker pool.");

    await dialog
      .getByRole("navigation", { name: "All files in this list" })
      .getByRole("button", { name: "build.log, 8 of 11" })
      .click();
    await expect(dialog).toContainText(
      "This shows the first 512 KB. Download the file to read all of it.",
    );
  });

  test("Markdown shows formatted, toggles to source and resets on a move", async ({
    page,
  }) => {
    await openGallery(page);
    await tile(page, "release-plan.md").click();

    const dialog = viewer(page);
    const article = dialog.getByRole("article", { name: "release-plan.md" });

    await expect(
      article.getByRole("heading", { level: 3, name: "Release plan" }),
    ).toBeVisible();
    await expect(article.getByRole("link", { name: "PLAT-1" })).toBeVisible();

    const source = dialog.getByRole("button", { name: "Show source" });

    await source.click();
    await expect(source).toHaveAttribute("aria-pressed", "true");
    await expect(
      dialog.getByRole("region", { name: "release-plan.md" }).locator("pre"),
    ).toContainText("# Release plan");

    await page.keyboard.press("ArrowRight");
    await expect(dialog).toHaveAccessibleName("project-brief.docx");
    await page.keyboard.press("ArrowLeft");
    await expect(
      dialog.getByRole("button", { name: "Show source" }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  test("Word renders in a frame and Escape inside it closes the viewer", async ({
    page,
  }) => {
    await openGallery(page);

    const opener = tile(page, "project-brief.docx");

    await opener.click();

    const frame = page.frameLocator(
      'iframe[title="project-brief.docx (Word document)"]',
    );

    await expect(frame.getByText("Project brief")).toBeVisible();
    await expect(
      frame.getByText("Design review", { exact: true }),
    ).toBeVisible();

    await frame.getByText("Project brief").click();
    await page.keyboard.press("Escape");
    await expect(viewer(page)).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test("Excel shows tabs, the grid and the hidden-sheet note", async ({
    page,
  }) => {
    await openGallery(page);
    await tile(page, "budget.xlsx").click();

    const dialog = viewer(page);
    const tabs = dialog.getByRole("tablist", { name: "Sheets in budget.xlsx" });

    await expect(tabs.getByRole("tab")).toHaveText(["Budget", "Progress"]);

    const grid = dialog.getByRole("region", { name: "Budget cells" });

    await expect(grid).toContainText("£1,250.50");
    await expect(grid).toContainText("42%");
    await expect(grid).toContainText("£2,950.75");
    await expect(dialog).toContainText(
      "1 hidden or chart sheet isn’t shown. Download the file to see it.",
    );

    await tabs.getByRole("tab", { name: "Budget" }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(tabs.getByRole("tab", { name: "Progress" })).toBeFocused();
    await expect(dialog).toHaveAccessibleName("budget.xlsx");
    await page.keyboard.press("Enter");
    await expect(
      dialog.getByRole("region", { name: "Progress cells" }),
    ).toBeVisible();
  });

  test("shows the too-big, unreadable and unsupported cards", async ({
    page,
  }) => {
    await openGallery(page);
    await tile(page, "full-export.xlsx").click();

    const dialog = viewer(page);

    await expect(dialog).toContainText(
      "This file is too big to preview here. Download it to open it in its own app.",
    );

    await page.keyboard.press("ArrowRight");
    await expect(dialog).toContainText(
      "Subspace couldn't read this file to preview it. Download it to open it in its own app.",
    );

    await page.keyboard.press("ArrowRight");
    await expect(dialog).toContainText(
      "Subspace can't show this type of file. Download it to open it in its own app.",
    );
  });

  test("downloads the file under its own name", async ({ page }) => {
    await openGallery(page);
    await tile(page, "budget.xlsx").click();

    const downloading = page.waitForEvent("download");

    await viewer(page).getByRole("button", { name: "Download" }).click();

    const download = await downloading;

    expect(download.suggestedFilename()).toBe("budget.xlsx");
  });

  test("a failed load shows the error card and Try again", async ({ page }) => {
    await openGallery(
      page,
      `${asAdmin}&fail=500:/api/v1/issues/attachments/${textFileId}`,
    );
    await tile(page, "deployment-notes.txt").click();

    const dialog = viewer(page);

    await expect(dialog.getByRole("alert")).toContainText(
      "deployment-notes.txt didn’t open",
    );
    await dialog.getByRole("button", { name: "Try again" }).click();
    await expect(
      dialog
        .getByRole("region", { name: "deployment-notes.txt" })
        .locator("pre"),
    ).toContainText("Drain the worker pool.");
  });

  test("Markdown file links and images open the viewer", async ({ page }) => {
    await openGallery(page);
    await page.getByRole("link", { name: "release plan" }).click();

    const dialog = viewer(page);

    await expect(dialog).toHaveAccessibleName("release-plan.md");
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("link", { name: "release plan" }),
    ).toBeFocused();

    await page.getByRole("button", { name: /screenshot\.png/u }).click();
    await expect(dialog).toHaveAccessibleName("screenshot.png");
  });

  test("documents open with Open page", async ({ page }) => {
    await openGallery(page);

    const documents = page.getByRole("list", { name: "Documents" });

    await documents
      .getByRole("button", { name: /^Mobile release plan,/u })
      .click();

    const dialog = viewer(page);

    await expect(dialog).toContainText("Three steps to the app stores");
    await expect(dialog.getByRole("link", { name: "Open page" })).toBeVisible();

    await page.keyboard.press("ArrowLeft");
    await expect(
      dialog.getByRole("article", { name: "Platform API architecture" }),
    ).toContainText("The API keeps its state in one database");
  });

  test("on a phone, code wraps until switched off, then scrolls like a wide table", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openGallery(page);

    const table = page.getByRole("group", { name: "Table", exact: true });
    const code = page.getByRole("group", { name: "Code block", exact: true });

    expect(
      await code.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "Wrap", pressed: true }).click();
    await expect(
      page.getByRole("button", { name: "Wrap", pressed: false }),
    ).toBeVisible();

    for (const block of [table, code]) {
      const overflow = await block.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      );

      expect(overflow).toBeGreaterThan(0);
      await block.focus();
      await expect(block).toBeFocused();
    }

    const pageOverflow = await page
      .locator("html")
      .evaluate((root) => root.scrollWidth - root.clientWidth);

    expect(pageOverflow).toBe(0);
    await expectNoViolations(page);
  });

  test("a document fills the viewer's stage on a wide screen", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    await openGallery(page);
    await page
      .getByRole("list", { name: "Documents" })
      .getByRole("button", { name: /^Platform API architecture,/u })
      .click();

    const dialog = viewer(page);

    const article = dialog.getByRole("article", {
      name: "Platform API architecture",
    });

    await expect(article).toContainText(
      "The API keeps its state in one database",
    );

    const [text, frame] = await Promise.all([
      article.boundingBox(),
      dialog.boundingBox(),
    ]);

    // Only the stage's padding, the Previous and Next lanes and the sheet's own
    // padding lie between the dialog's edges and the text.
    expect((text?.width ?? 0) + 300).toBeGreaterThan(frame?.width ?? Infinity);
  });
});
