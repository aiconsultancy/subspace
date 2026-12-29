import { expect, test } from "@playwright/test";
import { expectNoViolations } from "./helpers.ts";

const admin = "?as=admin&latency=0";

test("the initiative follows work pages, including counts and project choices", async ({
  page,
}) => {
  await page.goto(`/projects${admin}`);

  const mobile = page.getByRole("button", {
    name: "Mobile client",
    exact: true,
  });

  await mobile.click();
  await expect(page.getByRole("link", { name: "Mobile app" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Platform API" })).toBeHidden();
  await page.reload();
  await expect(mobile).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Collapse menu" }).click();
  await expect(mobile).toHaveText("Mo");
  const work = page.getByRole("list", { name: "Work" });

  for (const name of [
    "My issues",
    "Issues",
    "Trackers",
    "Documents",
    "Project evidence",
  ]) {
    await work.getByRole("link", { name, exact: true }).click();
    const picker = page.getByRole("combobox", { name: "Project", exact: true });
    await expect(
      picker.getByRole("option", { name: /MOB · Mobile app/u }),
    ).toHaveCount(1);
    await expect(picker.getByRole("option", { name: /PLAT/u })).toHaveCount(0);

    if (name === "My issues") {
      await expect(page.getByRole("link", { name: /MOB-3/u })).toBeVisible();
      await expect(page.getByRole("link", { name: /PLAT-4\b/u })).toBeHidden();
    }
  }

  await work.getByRole("link", { name: "Decisions", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "Proposed 2", pressed: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("list", { name: "Decisions" }).getByRole("listitem"),
  ).toHaveCount(2);
  await page.getByRole("button", { name: "Research" }).click();
  await expect(
    page.getByRole("heading", { name: "No projects yet" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "All initiatives" }).click();
  await expect(
    page.getByRole("button", { name: "Proposed 10", pressed: true }),
  ).toBeVisible();
});

test("an outside record opens without changing the saved initiative", async ({
  page,
}) => {
  await page.goto(`/projects${admin}`);

  const mobile = page.getByRole("button", {
    name: "Mobile client",
    exact: true,
  });

  await mobile.click();
  await page.goto(`/issues/PLAT-31${admin}`);
  await expect(page.getByRole("region", { name: "Activity" })).toBeVisible();

  const change = page.getByRole("button", {
    name: "Switch to Platform launch",
  });

  await expect(change).toBeVisible();
  await expectNoViolations(page);
  await page.goBack();
  await expect(mobile).toHaveAttribute("aria-pressed", "true");
  await page.goto(`/projects/PLAT/issues${admin}`);
  await expect(page.getByRole("link", { name: /PLAT-4\b/u })).toBeVisible();
  await change.click();
  await expect(
    page.getByRole("button", { name: "Platform launch", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(change).toBeHidden();
});
