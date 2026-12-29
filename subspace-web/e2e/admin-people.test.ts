import { expect, test } from "@playwright/test";

import { expectNoViolations } from "./helpers.ts";

const people = "/admin/people?as=admin&latency=0";

for (const theme of ["dark", "light"] as const) {
  test.describe(`People in the ${theme} theme`, () => {
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((stored) => {
        globalThis.localStorage.setItem("subspace.theme", stored);
      }, theme);
    });

    test("has no accessibility violations", async ({ page }) => {
      await page.goto(people);
      await expect(
        page.getByRole("heading", { name: "People 9" }),
      ).toBeVisible();
      await expect(page).toHaveTitle("People · Subspace");

      await expectNoViolations(page);
    });

    test("has no violations with a drawer open", async ({ page }) => {
      await page.goto(people);
      await page
        .getByRole("button", { name: "Change access for Jonas Weber" })
        .click();
      await expect(
        page.getByRole("dialog", { name: /Jonas Weber/u }),
      ).toBeVisible();
      await expect(
        page.getByRole("combobox", { name: "Research" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });

    test("has no violations on a narrow screen", async ({ page }) => {
      await page.setViewportSize({ width: 480, height: 900 });
      await page.goto(people);
      await expect(
        page.getByRole("heading", { name: "Awaiting access 2" }),
      ).toBeVisible();

      await expectNoViolations(page);
    });
  });
}

test.describe("People by keyboard", () => {
  test("gives someone awaiting access a role", async ({ page }) => {
    await page.goto(people);

    const give = page.getByRole("button", { name: "Give access to Mei Lin" });

    await give.focus();
    await page.keyboard.press("Enter");

    const drawer = page.getByRole("dialog", { name: "Give Mei Lin access" });

    await expect(drawer).toBeVisible();
    await drawer.getByRole("combobox", { name: "Initiative" }).focus();
    await drawer
      .getByRole("combobox", { name: "Initiative" })
      .selectOption({ label: "Research" });
    await page.keyboard.press("Tab");
    await expect(
      drawer.getByRole("radio", { name: /Contributor/u }),
    ).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(drawer.getByRole("radio", { name: /Viewer/u })).toBeChecked();
    await drawer.getByRole("button", { name: "Give access" }).focus();
    await page.keyboard.press("Enter");

    const notice = page.getByText("Mei Lin can now view Research.");

    await expect(notice).toBeVisible();
    await expect(page.locator("output", { has: notice })).toBeFocused();
    await expect(
      page.getByRole("heading", { name: "Awaiting access 1" }),
    ).toBeVisible();
  });

  test("closes the Change drawer with Escape, back on its button", async ({
    page,
  }) => {
    await page.goto(people);

    const change = page.getByRole("button", {
      name: "Change access for Noor Haddad",
    });

    await change.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(change).toBeFocused();
  });

  test("confirms an initiative role before it is saved", async ({ page }) => {
    const writes: string[] = [];

    page.on("request", (request) => {
      if (["PUT", "DELETE"].includes(request.method()))
        writes.push(request.method());
    });
    await page.setViewportSize({ width: 320, height: 480 });
    await page.goto(people);
    await page
      .getByRole("button", { name: "Change access for Rui Barros" })
      .press("Enter");

    const drawer = page.getByRole("dialog", { name: /Rui Barros/u });
    const role = drawer.getByRole("combobox", { name: "Research" });

    await expect(role).toHaveValue("");
    await role.focus();
    // At the bottom of the panel, its question would start out of view.
    await role.evaluate((list) => {
      list.scrollIntoView({ block: "end" });
    });
    // Each letter changes a closed list, and on some systems an arrow key
    // does too; none of them may write.
    await page.keyboard.press("c");
    await expect(role).toHaveValue("contributor");
    // Within a second of another letter, the list looks for both together.
    await expect(async () => {
      await page.keyboard.press("v");
      await expect(role).toHaveValue("viewer", { timeout: 1100 });
    }).toPass();
    await expect(
      drawer.getByText(
        "Change Rui Barros’s role in Research from “No access” to “Viewer”?",
      ),
    ).toBeInViewport({ ratio: 1 });
    await expect(role).toBeFocused();
    await expectNoViolations(page);
    expect(writes).toStrictEqual([]);

    await page.keyboard.press("Tab");
    await expect(drawer.getByRole("button", { name: "Change" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(drawer.getByText("Saved as “Viewer”.")).toBeInViewport({
      ratio: 1,
    });
    await expect(role).toBeFocused();
    expect(writes).toStrictEqual(["PUT"]);
  });

  test("dismisses and shows again", async ({ page }) => {
    await page.goto(people);
    await page
      .getByRole("button", { name: "Dismiss Tom Okafor on this device" })
      .focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Awaiting access 1" }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Awaiting access 1" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Show them again" }).focus();
    await page.keyboard.press("Enter");
    await expect(
      page.getByRole("heading", { name: "Awaiting access 2" }),
    ).toBeVisible();
  });
});

for (const [name, theme, width, height] of [
  ["a small phone", "dark", 320, 660],
  ["a phone", "light", 393, 852],
  ["a phone on its side", "light", 852, 393],
] as const) {
  test(`changes a fleet role by keyboard on ${name}`, async ({ page }) => {
    const writes: string[] = [];

    page.on("request", (request) => {
      if (request.method() === "PUT") writes.push(request.postData() ?? "");
    });
    await page.setViewportSize({ width, height });
    await page.addInitScript((stored) => {
      globalThis.localStorage.setItem("subspace.theme", stored);
    }, theme);
    await page.goto(people);
    await page
      .getByRole("button", { name: "Change access for Rui Barros" })
      .press("Enter");

    const drawer = page.getByRole("dialog", { name: /Rui Barros/u });
    const role = drawer.getByRole("combobox", { name: "Example fleet" });

    await expect(role).toHaveValue("fleetAdmin");
    // Each letter changes a closed list, and on some systems an arrow key
    // does too; none of them may write. Two choices start with this one, and
    // it goes from one to the next.
    await role.press("o");
    await expect(role).toHaveValue("");
    await role.press("o");
    await expect(role).toHaveValue("observer");
    await expect(
      drawer.getByText(/^Change Rui Barros’s access to Example fleet from /u),
    ).toBeInViewport({ ratio: 1 });
    await expectNoViolations(page);
    expect(writes).toStrictEqual([]);

    await page.keyboard.press("Tab");
    await expect(drawer.getByRole("button", { name: "Change" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(drawer.getByText("Saved as “Observer”.")).toBeInViewport({
      ratio: 1,
    });
    await expect(role).toBeFocused();
    expect(writes).toHaveLength(1);
    await expect
      .poll(async () =>
        drawer.evaluate((panel) => panel.scrollWidth - panel.clientWidth),
      )
      .toBe(0);
  });
}

for (const [width, height] of [
  [320, 660],
  [393, 852],
  [852, 393],
  [1280, 800],
] as const) {
  test(`keeps Change in view as permissions are ticked at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height });
    await page.goto(people);
    await page
      .getByRole("button", { name: "Change access for Rui Barros" })
      .click();

    const drawer = page.getByRole("dialog", { name: /Rui Barros/u });

    const fleet = drawer.getByRole("group", {
      name: "Training fleet",
      exact: true,
    });

    await fleet.getByRole("combobox").selectOption("admiral");

    for (const name of ["OfficerCode", "pairing", "provider management"]) {
      await fleet.getByRole("checkbox", { name: `Allow ${name}` }).check();
      // Scrolling stops at a whole pixel, which the button may not start at.
      await expect(
        fleet.getByRole("button", { name: "Change" }),
      ).toBeInViewport({ ratio: 0.9 });
    }
  });
}
