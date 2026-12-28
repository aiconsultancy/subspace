import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

test("searches the Documents tabs and returns from a pinned issue revision", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/documents?project=PLAT&as=contributor&latency=0");

  await expect(
    page.getByRole("link", { name: /^Platform API architecture/u }),
  ).toBeVisible();

  const tab = page.getByRole("button", { name: "Issue documents" });

  await tab.focus();
  await page.keyboard.press("Enter");
  const search = page.getByRole("searchbox", { name: "Search documents" });

  await search.fill("session storage");
  await search.press("Enter");
  const match = page.getByRole("link", { name: /^Session storage design/u });

  await expect(match).toHaveAttribute("href", /revision=5/u);
  await expectNoViolations(page);

  const overflow = await page
    .locator("html")
    .evaluate((root) => root.scrollWidth - root.clientWidth);

  expect(overflow).toBe(0);
  await match.click();
  await expect(
    page.getByRole("heading", { name: "PLAT-DOC-4", level: 1 }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Revision 3" }).click();
  await expect(
    page
      .getByRole("region", { name: "Human approval history · revision 3" })
      .getByText("Approval recorded"),
  ).toBeVisible();
  await page.getByRole("link", { name: "Back to Documents" }).click();
  await expect(tab).toHaveAttribute("aria-pressed", "true");
  await expect(search).toHaveValue("session storage");
  await expect(match).toBeVisible();
});

test("pastes an image into project files and asks before leaving its upload", async ({
  page,
}) => {
  test.slow();
  await page.goto("/documents?project=PLAT&as=contributor&latency=0");
  const files = page.getByRole("region", { name: /^Files/u });

  // The first load builds the app, so it has a limit of its own.
  await expect(files.getByLabel("Add files")).toBeAttached({ timeout: 60_000 });
  // From here answers are slow, so that the upload can be seen and left.
  await page.evaluate(
    'import("/src/mocks/state.ts").then((mock) => mock.setLatency(1500))',
  );
  await page.locator("body").evaluate((body) => {
    const view = body.ownerDocument.defaultView;

    if (!view) throw new Error("Missing browser window.");

    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPZ8AAAAASUVORK5CYII=";

    const bytes = Uint8Array.from(atob(png), (value) => value.charCodeAt(0));
    const data = new view.DataTransfer();

    data.items.add(
      new view.File([bytes], "catalogue-check.png", { type: "image/png" }),
    );
    body.dispatchEvent(
      new view.ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: data,
      }),
    );
  });

  await expect(
    files.getByRole("progressbar", { name: "Adding catalogue-check.png" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Issue documents" }).click();

  const warning = page.getByRole("alertdialog", {
    name: "Leave while files are uploading?",
  });

  await expect(warning).toBeVisible();
  await warning.getByRole("button", { name: "Stay" }).click();

  const uploaded = files.getByRole("button", {
    name: /^catalogue-check\.png/u,
  });

  await expect(uploaded).toBeVisible();
  await uploaded.click();
  await expect(
    page.getByRole("dialog", { name: "catalogue-check.png" }),
  ).toBeVisible();
});
