import { expect, test } from "@playwright/test";

test("shares the comment order and keeps replies oldest first", async ({
  page,
}) => {
  await page.goto("/decisions/D-00041-PLAT?as=admin&latency=0", {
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

  await panel.getByRole("button", { name: /^People/u }).click();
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

test("expands the linked agent update and allows keyboard collapse", async ({
  page,
}) => {
  await page.goto(
    "/decisions/D-00041-PLAT?as=admin&latency=0#comment-00000000-0000-4000-8000-000000000910",
  );
  const panel = page.getByRole("region", { name: "Comments", exact: true });

  const update = panel
    .getByRole("article")
    .filter({ hasText: "Started the restart test." });

  await expect(update).toBeFocused();
  const toggle = panel.getByRole("button", { name: /3 routine updates/u });
  await toggle.press("Space");
  await expect(update).toBeHidden();
  await expect(
    panel.getByText("Needs attention", { exact: true }),
  ).toBeVisible();
  await panel.getByRole("button", { name: /^People/u }).press("Enter");
  await expect(panel.getByText("No threads match this filter.")).toBeVisible();
});
