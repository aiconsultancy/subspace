import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { holdNextRequest } from "@/test/hold-request.ts";
import { goOffline } from "@/test/offline.ts";
import { renderApp } from "@/test/render.tsx";

const box = (name: string) => screen.getByRole("textbox", { name });

/** Opens the comments on a decision, and holds the next one that is sent. */
async function discussion() {
  await renderApp("/decisions/D-00042-PLAT");

  const panel = within(await screen.findByRole("region", { name: "Comments" }));
  const [reply] = await panel.findAllByRole("button", { name: "Reply" });

  if (!reply) throw new Error("There is no comment to reply to.");

  await userEvent.click(reply);

  return { panel, request: holdNextRequest("*/api/v1/decisions/:id/comments") };
}

describe("a comment on a decision that is being sent", () => {
  it("takes no more text, so it is not posted twice, while a reply does", async () => {
    const { panel, request } = await discussion();

    await userEvent.type(box("Add a comment"), "First");
    await userEvent.click(panel.getByRole("button", { name: "Comment" }));
    await userEvent.type(box("Add a comment"), " and second");
    expect(box("Add a comment")).toHaveValue("First");
    await userEvent.type(box("Reply to comment"), "A reply");
    expect(box("Reply to comment")).toHaveValue("A reply");
    request.release();
    await expect(
      panel.findByText("First", { selector: "p" }),
    ).resolves.toBeVisible();
    expect(box("Add a comment")).toHaveValue("");
  });

  it("does the same for a reply, while a new comment takes text", async () => {
    const { panel, request } = await discussion();

    await userEvent.type(box("Reply to comment"), "First");
    // Past Cancel, to the button that sends it.
    await userEvent.keyboard("{Tab}{Tab}{Enter}");
    await userEvent.type(box("Reply to comment"), " and second");
    expect(box("Reply to comment")).toHaveValue("First");
    await userEvent.type(box("Add a comment"), "A comment");
    expect(box("Add a comment")).toHaveValue("A comment");
    request.release();
    await expect(
      panel.findByText("First", { selector: "p" }),
    ).resolves.toBeVisible();
    expect(
      screen.queryByRole("textbox", { name: "Reply to comment" }),
    ).toBeNull();
  });

  it("gives the text back at once when there is no network", async () => {
    const { panel } = await discussion();

    await userEvent.type(box("Add a comment"), "First");
    goOffline();
    await userEvent.click(panel.getByRole("button", { name: "Comment" }));
    await expect(panel.findByRole("alert")).resolves.toHaveTextContent(
      /connection/iu,
    );
    await userEvent.type(box("Add a comment"), " and second");
    expect(box("Add a comment")).toHaveValue("First and second");
  });
});
