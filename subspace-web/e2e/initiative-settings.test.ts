import { expect, test } from "@playwright/test";

const platform = "00000000-0000-4000-8000-000000000101";

test("archives an initiative and restores it before editing its child", async ({
  page,
}) => {
  await page.goto(`/projects?initiative=${platform}&as=admin&latency=0`);
  await page.getByRole("button", { name: "Initiative settings" }).click();
  await page
    .getByRole("button", { name: "Archive initiative", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Archive initiative" })
    .click();
  await expect(
    page.getByText("Archived branch", { exact: true }),
  ).toBeVisible();

  await page.getByRole("link", { name: /Payments ·/u }).click();
  // Its parent's page, with a settings button of its own, stays until then.
  await expect(
    page.getByRole("heading", { level: 1, name: "Payments" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Initiative settings" }).click();
  await expect(
    page.getByText("Restore the archived parent before making changes."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Restore initiative" }),
  ).toHaveCount(0);

  await page.getByRole("link", { name: "Projects", exact: true }).click();
  await page.getByRole("button", { name: "Archived initiatives" }).click();
  await page
    .getByRole("region", { name: "Archived initiatives" })
    .getByRole("link", { name: "Platform launch" })
    .click();
  await page.getByRole("button", { name: "Initiative settings" }).click();
  await page
    .getByRole("button", { name: "Restore initiative", exact: true })
    .click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Restore initiative" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Initiative details" }),
  ).toBeVisible();
});

test("uses the initiative repository catalogue and protects linked repositories", async ({
  page,
}) => {
  await page.goto(`/projects?initiative=${platform}&as=admin&latency=0`);
  await page.getByRole("button", { name: "Initiative settings" }).click();

  const settings = page.getByRole("region", {
    name: "Fleets and repositories",
  });

  await settings
    .getByRole("textbox", { name: "GitHub repository" })
    .fill("example/tools");
  await settings.getByRole("button", { name: "Add repository" }).click();

  const checkout = settings.getByRole("checkbox", {
    name: "Fleet checkout for example/tools",
  });

  await checkout.click();
  await expect(checkout).toBeChecked();
  await settings.getByRole("button", { name: "Remove example/tools" }).click();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(checkout).toBeChecked();
  await settings.getByRole("button", { name: "Remove example/tools" }).click();
  await page.getByRole("button", { name: "Remove repository" }).click();
  await expect(checkout).toHaveCount(0);
  await expect(
    settings.getByRole("button", { name: "Remove marsh/tracker" }),
  ).toBeDisabled();
  await expect(
    settings.getByRole("link", { name: "Platform API" }),
  ).toHaveAttribute("href", "/projects/PLAT/settings#repositories");
});
