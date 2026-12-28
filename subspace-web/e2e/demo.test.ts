/**
 * The public, read-only demo as another site's static host serves it: built
 * by `pnpm build:demo` for a folder, and served by `scripts/serve-demo.ts`,
 * which answers nothing outside that folder.
 */
import { test as base, expect } from "@playwright/test";

import { expectNoViolations, signOut } from "./helpers.ts";

import type { Page } from "@playwright/test";

const refusal =
  "This is a read-only demo, so nothing is saved. Install Subspace to make changes.";

const fleet = "00000000-0000-4000-8000-000000000040";
const anvil = "00000000-0000-4000-8000-000000070004";

/** Every test fails on a request outside the demo's folder, or on an error. */
const test = base.extend<{ quiet: undefined }>({
  quiet: [
    async ({ page, baseURL }, use) => {
      const folder = baseURL?.replace(/\/$/u, "") ?? "";
      const problems: string[] = [];

      page.on("request", (request) => {
        const url = request.url();

        if (!url.startsWith(folder) && !/^(?:blob|data):/u.test(url))
          problems.push(`${request.method()} ${url}`);
      });

      page.on("console", (message) => {
        if (message.type() === "error") problems.push(message.text());
      });

      page.on("pageerror", (error) => {
        problems.push(error.message);
      });

      await use(undefined);

      expect(problems).toStrictEqual([]);
      expect(page.context().serviceWorkers()).toHaveLength(0);
    },
    { auto: true },
  ],
});

/** The strip above every page; the shell is ready once it shows. */
function strip(page: Page) {
  return page.getByRole("complementary", { name: "About this demo" });
}

/** Waits for a toast beside the test, because one soon goes again. */
function watchToasts(page: Page) {
  const seen: string[] = [];
  const toast = page.locator("[data-sonner-toast]").first();

  async function watch() {
    try {
      seen.push((await toast.textContent({ timeout: 0 })) ?? "");
    } catch {
      // The test has ended and its page is closed.
    }
  }

  void watch();

  return seen;
}

const pages = [
  ["inbox", "Inbox"],
  ["channels/comms", "Channels"],
  [`channels/${fleet}/${anvil}`, "Channels"],
  [`channels/${fleet}/starbase?tab=messages`, "Channels"],
  ["issues/mine", "My issues"],
  ["issues?project=PLAT", "Issues"],
  ["issues?project=PLAT&layout=board", "Issues"],
  ["issues/PLAT-31", "PLAT-31"],
  ["trackers?project=PLAT", "Trackers"],
  ["decisions", "Decisions"],
  ["decisions/D-00042-PLAT", "D-00042-PLAT"],
  ["projects", "Projects"],
  ["projects/PLAT", "Platform API"],
  ["projects/PLAT/settings", "Project settings"],
  ["documents?project=PLAT", "Documents"],
  ["documents/PLAT-DOC-4", "PLAT-DOC-4"],
  ["project-evidence?project=PLAT", "Project evidence"],
  ["admin/people", "People"],
  ["admin/access", "Initiatives and access"],
  ["admin/fleet-activity", "Fleet activity"],
  ["admin/fleet-access", "Fleet access"],
  ["admin/document-types", "Organisation"],
] as const;

test.describe("the demo", () => {
  for (const [address, heading] of pages)
    test(`opens ${address} signed in, with nothing wrong`, async ({ page }) => {
      await page.goto(address);
      await expect(
        page.getByRole("heading", { level: 1, name: heading }),
      ).toBeVisible();
      await expect(strip(page)).toBeVisible();
      await expect(page.locator("[aria-busy=true]")).toHaveCount(0);
      await expect(page.getByRole("alert")).toHaveCount(0);
      expect(page.url()).toContain(address.replace(/\?.*$/u, ""));
    });

  test("starts at the folder with or without its slash", async ({ page }) => {
    for (const address of ["/subspace/demo", "/subspace/demo/"]) {
      await page.goto(address);
      await expect(
        page.getByRole("heading", { level: 1, name: "Needs you" }),
      ).toBeVisible();
      await expect(page).toHaveURL(/\/subspace\/demo\/?$/u);
    }
  });

  test("keeps every link in its folder, and a reload on its page", async ({
    page,
  }) => {
    await page.goto("issues/PLAT-31");
    await expect(
      page.getByRole("region", { name: "Description" }).getByRole("link"),
    ).not.toHaveCount(0);

    const outside = await page
      .getByRole("link")
      .evaluateAll((links) =>
        links
          .map((link) => link.getAttribute("href") ?? "")
          .filter(
            (href) =>
              !/^(?:https:|#|mailto:)/u.test(href) &&
              !href.startsWith("/subspace/demo/"),
          ),
      );

    expect(outside).toStrictEqual([]);

    await page
      .getByRole("region", { name: "Description" })
      .getByRole("link", { name: "PLAT-12" })
      .click();
    await expect(page).toHaveURL(/\/subspace\/demo\/issues\/PLAT-12$/u);
    await page.reload();
    await expect(
      page.getByRole("heading", { level: 1, name: "PLAT-12" }),
    ).toBeVisible();

    await page
      .getByRole("navigation", { name: "Main menu" })
      .getByRole("link", { name: "Decisions" })
      .click();
    await expect(page).toHaveURL(/\/subspace\/demo\/decisions$/u);
  });

  test("refuses an answer to a decision, and says why", async ({ page }) => {
    await page.goto("decisions/D-00042-PLAT");
    await page.getByRole("radio", { name: /Expire after 30 days/u }).check();
    await page.getByRole("button", { name: "Answer", exact: true }).click();

    await expect(page.getByRole("alert")).toHaveText(refusal);
  });

  test("puts a moved card back, and says why", async ({ page }) => {
    await page.goto("issues?project=PLAT&layout=board");
    await page.getByRole("button", { name: "Move PLAT-21 to…" }).click();
    await page.getByRole("menuitem", { name: "In progress" }).click();

    await expect(page.getByRole("alert")).toContainText(
      `PLAT-21 was not moved. ${refusal}`,
    );
    await expect(
      page
        .getByRole("region", { name: "Backlog", exact: true })
        .getByRole("link", { name: /^PLAT-21:/u }),
    ).toBeVisible();
  });

  test("refuses a comment, says why, and keeps its text", async ({ page }) => {
    await page.goto("issues/PLAT-31");

    const comment = page.getByRole("textbox", { name: "Add a comment" });

    await comment.fill("On it.");
    await page.getByRole("button", { name: "Comment", exact: true }).click();

    await expect(page.getByRole("alert")).toHaveText(refusal);
    await expect(comment).toHaveValue("On it.");
  });

  test("shows each ship's messages, with tiles for the work they name", async ({
    page,
  }) => {
    await page.goto(`channels/${fleet}/${anvil}?tab=messages`);

    const completed = page
      .getByRole("article", { name: "Message from Moss" })
      .filter({ hasText: "is completed." });

    await expect(completed).toBeVisible();
    await expect(
      completed.getByRole("link", { name: /^WEB-(?:29|30|31)$/u }),
    ).toHaveCount(3);

    const list = page.getByRole("navigation", { name: "Channels" });

    for (const [ship, text] of [
      ["Beacon", "Please try the whole page"],
      ["Compass", "your status is two days old"],
      ["Harbour", "I will answer it before you start."],
      ["Skiff", "The order holds on my test phone now"],
    ] as const) {
      await list
        .getByRole("link", { name: new RegExp(`^${ship}`, "u") })
        .click();
      await page.getByRole("link", { name: "Messages", exact: true }).click();
      await expect(page.getByText(text)).toBeVisible();
    }
  });

  test("refuses a message, says why, and keeps its text", async ({ page }) => {
    await page.goto(`channels/${fleet}/${anvil}?tab=messages`);

    const box = page.getByRole("textbox", { name: "Message #example-anvil" });

    await box.fill("Well done.");
    await box.press("Enter");
    await expect(page.getByRole("alert")).toContainText(refusal);
    await expect(page.getByRole("alert")).toContainText("Well done.");
    await expect(
      page.getByRole("article", { name: "Message from ada" }),
    ).toHaveCount(1);
  });

  test("refuses a reaction, and says why", async ({ page }) => {
    await page.goto(`channels/${fleet}/${anvil}?tab=messages`);

    const reaction = page.getByRole("button", { name: /🎉/u }).first();

    await expect(reaction).toBeVisible();

    const toasts = watchToasts(page);

    await reaction.click();
    await expect(() => {
      expect(toasts).toStrictEqual([refusal]);
    }).toPass();
    await expect(reaction).toHaveAttribute("aria-pressed", "false");
  });

  test("refuses a file, and says why on its row", async ({ page }) => {
    await page.goto("issues/PLAT-31");
    await page.getByLabel("Add files").setInputFiles({
      name: "checklist.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Checklist"),
    });

    await expect(
      page.getByRole("listitem").filter({ hasText: "checklist.txt" }),
    ).toContainText(refusal);
  });

  test("leads back to the list an issue was opened from", async ({ page }) => {
    await page.goto("trackers?project=PLAT");
    await page
      .getByRole("main")
      .getByRole("link", { name: /PLAT-1\b/u })
      .first()
      .click();
    await expect(
      page.getByRole("heading", { level: 1, name: "PLAT-1" }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("navigation", { name: "Breadcrumb" })
        .getByRole("link", { name: "Trackers" }),
    ).toBeVisible();
  });

  test("runs at the sample data's own time", async ({ page }) => {
    await page.goto("issues/mine");
    await expect(strip(page)).toBeVisible();

    expect(await page.evaluate(() => new Date().toISOString())).toMatch(
      /^2026-12-03T17:4/u,
    );
  });

  test("opens a notification without trying to mark it read", async ({
    page,
  }) => {
    await page.goto("inbox");
    const toasts = watchToasts(page);

    await page
      .getByRole("main")
      .getByRole("link", { name: "You were mentioned in PLAT-31" })
      .click();
    await expect(
      page.getByRole("heading", { level: 1, name: "PLAT-31" }),
    ).toBeVisible();
    await page.goBack();
    await expect(
      page.getByRole("button", {
        name: "Mark read: You were mentioned in PLAT-31",
      }),
    ).toBeVisible();
    expect(toasts).toStrictEqual([]);
  });

  test("opens a mention from Needs you without trying to mark it read", async ({
    page,
  }) => {
    const mention = page.getByRole("link", { name: /^Mention · PLAT-31/u });

    await page.goto("/subspace/demo/");
    const toasts = watchToasts(page);

    await mention.click();
    await expect(
      page.getByRole("heading", { level: 1, name: "PLAT-31" }),
    ).toBeVisible();
    await page.goBack();
    await expect(mention).toBeVisible();
    expect(toasts).toStrictEqual([]);
  });

  test("signs out and in again, as another of its people", async ({ page }) => {
    await page.goto("projects");
    await expect(strip(page)).toBeVisible();
    await signOut(page);
    await expect(page).toHaveURL(/\/subspace\/demo\/sign-in/u);

    await page
      .getByRole("combobox", { name: "View as" })
      .selectOption("contributor");
    await expect(page.getByRole("combobox")).toHaveCount(1);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(
      page.getByRole("button", { name: "Account: Rui Barros" }),
    ).toBeVisible();
  });

  for (const theme of ["dark", "light"] as const)
    test(`says what it is, in the ${theme} theme`, async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
      await page.setViewportSize({ width: 375, height: 740 });
      await page.goto("issues/mine");

      await expect(strip(page)).toContainText(
        "Live demo with sample data. Read-only.",
      );
      await expect(
        strip(page).getByRole("link", { name: "About Subspace" }),
      ).toHaveAttribute("href", "https://aicd.io/subspace");
      await expect(
        strip(page).getByRole("link", { name: "GitHub" }),
      ).toHaveAttribute("href", "https://github.com/aiconsultancy/subspace");
      await expect(page.locator('meta[name="robots"]')).toHaveAttribute(
        "content",
        "noindex",
      );
      await expectNoViolations(page);
    });
});

// Not `test`: the browser reports each file that does not arrive. And only a
// built site says so in the way that the app listens for.
base(
  "stays open offline when a page's file does not arrive",
  async ({ context, page }) => {
    // The error page's own file comes after the start.
    await page.goto("issues/mine", { waitUntil: "networkidle" });
    await context.setOffline(true);

    const decisions = page.getByRole("link", { name: /^Decisions/u }).first();

    await decisions.click();
    await expect(
      page.getByRole("heading", { name: "This page did not load" }),
    ).toBeVisible();
    await expect(decisions).toBeVisible();

    await context.setOffline(false);
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(
      page.getByRole("heading", { name: "Decisions" }),
    ).toBeVisible();
  },
);
