import { AxeBuilder } from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

import type { Page } from "@playwright/test";

/** The mock's sample invite, which works once per tab. */
const sampleInvite = `spair1.${"EXAMPLE".repeat(9)}x`;

async function expectNoViolations(page: Page) {
  const results = await new AxeBuilder({ page }).analyze();

  expect(results.violations).toStrictEqual([]);
}

/**
 * Reads the paired record from IndexedDB in the page, as text because the
 * end-to-end tests compile without the DOM library: the label, fingerprint
 * and whether the private key could be exported. Null when there is none.
 */
const readStoredDevice = `new Promise((resolve, reject) => {
  const open = indexedDB.open("subspace-pairing");
  open.onerror = () => reject(open.error);
  open.onsuccess = () => {
    const db = open.result;
    if (!db.objectStoreNames.contains("devices")) return resolve(null);
    const read = db.transaction("devices").objectStore("devices").get("paired");
    read.onerror = () => reject(read.error);
    read.onsuccess = () => {
      const value = read.result;
      resolve(value ? {
        label: value.label,
        fingerprint: value.fingerprint,
        privateKeyExtractable: value.keyPair.privateKey.extractable,
        privateKeyType: value.keyPair.privateKey.type,
      } : null);
    };
  };
})`;

async function storedDevice(page: Page): Promise<unknown> {
  return page.evaluate(readStoredDevice);
}

async function pairThisBrowser(page: Page, label = "Test browser") {
  await page.goto("/pair?auth=pairing&latency=0");
  await page.getByLabel("Invite").fill(sampleInvite);
  await page.getByLabel("Name for this browser (optional)").fill(label);
  await page.getByRole("button", { name: "Pair this browser" }).click();
  await expect(page.getByRole("button", { name: /^Account:/u })).toBeVisible();
}

async function signOut(page: Page) {
  await page.getByRole("button", { name: /^Account:/u }).click();
  await page
    .getByRole("group", { name: "Account" })
    .getByRole("button", { name: "Sign out" })
    .click();
}

test.describe("workstation pairing", () => {
  test("the pairing page has no accessibility violations", async ({ page }) => {
    await page.goto("/pair?auth=pairing&latency=0");
    await expect(page.getByLabel("Invite")).toHaveValue("");

    await expectNoViolations(page);
  });

  test("pairs, keeps a non-extractable key and stays signed in", async ({
    page,
  }) => {
    await pairThisBrowser(page);

    await expect(storedDevice(page)).resolves.toStrictEqual({
      label: "Test browser",
      fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
      privateKeyExtractable: false,
      privateKeyType: "private",
    });

    await page.reload();
    await expect(
      page.getByRole("button", { name: /^Account:/u }),
    ).toBeVisible();
  });

  test("refuses an invite that has been used", async ({ page }) => {
    await pairThisBrowser(page);
    await signOut(page);
    await page.goto("/pair?latency=0");
    await page.getByLabel("Invite").fill(sampleInvite);
    await page.getByRole("button", { name: "Pair this browser" }).click();

    await expect(page.getByText("This invite cannot be used")).toBeVisible();
    await expectNoViolations(page);
  });

  test("signs out and forgets the key", async ({ page }) => {
    await pairThisBrowser(page);
    await signOut(page);

    await expect(page).toHaveURL(/\/(?:sign-in|pair)\b/u);
    await expect(storedDevice(page)).resolves.toBeNull();
  });

  test("pairs another device from the account menu", async ({ page }) => {
    await pairThisBrowser(page);
    await page.getByRole("button", { name: /^Account:/u }).click();
    await page
      .getByRole("group", { name: "Account" })
      .getByRole("button", { name: "Pair another device" })
      .click();

    const drawer = page.getByRole("dialog", { name: "Pair another device" });
    const devices = drawer.getByRole("list", { name: "Your devices" });

    await expect(
      devices.getByRole("listitem").filter({ hasText: "Test browser" }),
    ).toContainText("This browser");

    await drawer.getByRole("button", { name: "Create invite" }).click();
    await expect(drawer.getByLabel("Invite", { exact: true })).toHaveValue(
      /^spair1\.[\w-]{64}$/u,
    );
    await expect(drawer.getByText("Treat it like a password")).toBeVisible();

    await expectNoViolations(page);
  });
});
