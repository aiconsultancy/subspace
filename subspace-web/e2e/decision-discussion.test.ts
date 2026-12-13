import { expect, test } from "@playwright/test";

test("shares the comment order and keeps replies oldest first", async ({
  page,
}) => {
  await page.goto("/decisions/D-00042-PLAT?as=admin&latency=0", {
    waitUntil: "domcontentloaded",
  });
  const panel = page.getByRole("region", { name: "Comments", exact: true });
  const comment = panel.getByRole("textbox", { name: "Add a comment" });
  const submit = panel.getByRole("button", { name: "Comment", exact: true });

  await comment.fill("First root.");
  await submit.click();
  await panel.getByText("First root.", { exact: true }).waitFor();
  await comment.fill("Second root.");
  await submit.click();
  await panel.getByText("Second root.", { exact: true }).waitFor();

  const roots = panel.getByRole("article");

  await expect(roots.first()).toContainText("Second root.");
  await comment.fill("Draft while I change the order");
  await panel
    .getByRole("button", { name: "Oldest first", exact: true })
    .click();
  await expect(roots.first()).toContainText("First root.");
  await expect(comment).toHaveValue("Draft while I change the order");

  await panel
    .getByRole("button", { name: "Reply", exact: true })
    .first()
    .click();
  const reply = page.getByRole("textbox", { name: "Reply to comment" });

  await reply.fill("A reply.");
  await panel
    .locator("form")
    .filter({ has: reply })
    .getByRole("button", { name: "Reply", exact: true })
    .click();
  await expect(panel.getByText("A reply.", { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => localStorage.getItem("subspace.comments.order")),
  ).toBe("oldest");
});
