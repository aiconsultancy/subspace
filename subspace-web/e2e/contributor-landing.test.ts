import { expect, test } from "@playwright/test";

test("chooses a project at sign-in and keeps My issues available", async ({
  page,
}) => {
  await page.goto("/?as=many-projects&latency=0");

  await expect(
    page.getByRole("heading", { name: "Choose a project" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Mobile app MOB" }).click();
  await expect(page).toHaveURL(/\/projects\/MOB$/u);
  await expect(
    page.getByRole("heading", { name: "Mobile app", level: 1 }),
  ).toBeVisible();

  await page.getByRole("link", { name: "My issues" }).click();
  await expect(page).toHaveURL(/\/issues\/mine$/u);

  await page.goto("/");
  await expect(page).toHaveURL(/\/projects\/MOB$/u);
});
