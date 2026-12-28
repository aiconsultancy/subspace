import { within } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { activity } from "@/test/conversation.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { goOffline } from "@/test/offline.ts";

describe("a new comment on an issue that is being sent", () => {
  it("takes no more text while a comment is being posted, so it is not posted twice", async () => {
    const { user, panel } = await activity();
    const box = within(panel).getByRole("textbox", { name: "Add a comment" });
    const held = holdNextRequest("*/api/v1/issues/PLAT-31/comments");

    await user.type(box, "First.");
    await user.click(within(panel).getByRole("button", { name: "Comment" }));
    await user.type(box, " Second.");
    expect(box).toHaveValue("First.");
    expect(box).toHaveFocus();
    held.release();

    await expect(
      within(panel).findByText("First.", { selector: "p" }),
    ).resolves.toBeVisible();
    expect(box).toHaveValue("");
    await user.type(box, "Second.");
    expect(box).toHaveValue("Second.");
  });

  it("gives the text back at once when there is no network", async () => {
    const { user, panel } = await activity();
    const box = within(panel).getByRole("textbox", { name: "Add a comment" });

    await user.type(box, "First.");
    goOffline();
    await user.click(within(panel).getByRole("button", { name: "Comment" }));
    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      /connection/iu,
    );
    await user.type(box, " Second.");
    expect(box).toHaveValue("First. Second.");
  });
});
