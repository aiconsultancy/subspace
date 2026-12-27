import { expect, test } from "@playwright/test";

test("a shared settings link survives reload and Back returns to the previous page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1190, height: 756 });
  await page.goto("/projects/PLAT?as=admin&latency=0");
  await expect(page).toHaveTitle("Platform API · Subspace");
  const previous = page.url();

  await page.goto("/projects/PLAT/settings/documents?as=admin&latency=0");
  const panel = page.getByRole("heading", { name: "Document approvals" });

  await expect(
    page.getByRole("button", { name: "Save approval settings" }),
  ).toBeVisible();
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(page).toHaveURL(
    /\/projects\/PLAT\/settings\?as=admin&latency=0#approvals$/u,
  );
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Save approval settings" }),
  ).toBeVisible();
  await expect(panel).toBeInViewport({ ratio: 1 });

  // The status is in the closed account menu.
  await expect(
    page.getByText("Live updates on", { exact: true }),
  ).toBeAttached();

  await page.goBack();
  await expect(page).toHaveURL(previous);
  await expect(page).toHaveTitle("Platform API · Subspace");
});
