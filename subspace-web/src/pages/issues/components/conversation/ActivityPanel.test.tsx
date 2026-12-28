import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { commentId } from "@/mocks/fixtures/issues-conversation.ts";
import { failNext } from "@/mocks/state.ts";
import { send } from "@/test/mock-requests.ts";
import { activity, article, formOf } from "@/test/conversation.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { renderApp } from "@/test/render.tsx";

/** The comment a field belongs to. */
function articleOf(field: HTMLElement) {
  const found = field.closest("article");

  if (!found) throw new Error("The field is not in a comment");

  return found;
}

describe("the conversation", () => {
  it("lists what happened, with the logged decision's key", async () => {
    const { panel } = await activity();

    expect(
      within(panel).getByText("moved this to In progress"),
    ).toBeInTheDocument();
    // The decision's key becomes a reference tile.
    await expect(
      within(panel).findByRole("link", { name: "D-00042-PLAT" }),
    ).resolves.toHaveAttribute("href", "/decisions/D-00042-PLAT");
    expect(
      within(panel).getByText("This comment was deleted."),
    ).toBeInTheDocument();
  });

  it("opens on all threads and keeps the people filter available", async () => {
    const { panel, user } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    expect(
      within(whose).getByRole("button", { name: /^All/u }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(within(panel).getByText(/sends a keepalive/u)).toBeVisible();
    await user.click(within(whose).getByRole("button", { name: /^People/u }));
    expect(
      within(whose).getByRole("button", { name: /^People/u }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(whose).toHaveTextContent("All3People2Agents1");
    expect(
      within(panel).queryByText(/sends a keepalive/u),
    ).not.toBeInTheDocument();
  });

  it("shows agents' threads or everyone's on request", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(within(whose).getByRole("button", { name: /^Agents/u }));
    expect(within(panel).getByText(/sends a keepalive/u)).toBeVisible();
    expect(
      within(panel).getByText("Resolved by Rui Barros"),
    ).toBeInTheDocument();
    expect(
      within(panel).queryByText(/Should the stream share/u),
    ).not.toBeInTheDocument();

    await user.click(within(whose).getByRole("button", { name: /^All/u }));
    expect(within(panel).getAllByRole("article")).toHaveLength(5);
  });

  it("says when nobody of the chosen kind has commented", async () => {
    await renderApp("/issues/PLAT-4");

    const panel = await screen.findByRole("region", { name: "Activity" });

    await userEvent.click(
      await within(panel).findByRole("button", { name: /^People/u }),
    );
    await expect(
      within(panel).findByText("No comments from people yet."),
    ).resolves.toBeInTheDocument();
    await userEvent.click(within(panel).getByRole("button", { name: /^All/u }));
    expect(
      within(panel).getByText(/Lists refresh after a change/u),
    ).toBeVisible();
  });

  it("keeps a reply's draft while other comments are shown", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Reply",
      }),
    );
    await user.type(
      within(panel).getByRole("textbox", { name: "Reply" }),
      "Half a thought",
    );
    await user.click(within(whose).getByRole("button", { name: /^Agents/u }));
    expect(
      within(panel).queryByRole("textbox", { name: "Reply" }),
    ).not.toBeInTheDocument();

    await user.click(within(whose).getByRole("button", { name: /^People/u }));
    expect(within(panel).getByRole("textbox", { name: "Reply" })).toHaveValue(
      "Half a thought",
    );
  });

  it("keeps an edit's draft while other comments are shown", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(
      within(article(panel, "Proxies buffer responses")).getByRole("button", {
        name: "Edit",
      }),
    );
    await user.type(
      within(panel).getByRole("textbox", { name: "Edit comment" }),
      " Thanks.",
    );
    await user.click(within(whose).getByRole("button", { name: /^Agents/u }));
    await user.click(within(whose).getByRole("button", { name: /^People/u }));

    expect(
      within(panel).getByRole("textbox", { name: "Edit comment" }),
    ).toHaveDisplayValue(/ Thanks\.$/u);
  });

  it("keeps an edit's draft when a reply sent before it lands", async () => {
    const { user, panel } = await activity();
    const held = holdNextRequest("*/api/v1/issues/PLAT-31/comments");

    await user.click(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Reply",
      }),
    );
    const reply = within(panel).getByRole("textbox", { name: "Reply" });

    await user.type(reply, "Agreed.");
    await user.click(
      within(formOf(reply)).getByRole("button", { name: "Reply" }),
    );
    await user.click(
      within(article(panel, "Proxies buffer responses")).getByRole("button", {
        name: "Edit",
      }),
    );
    await user.type(
      within(panel).getByRole("textbox", { name: "Edit comment" }),
      " Thanks.",
    );
    held.release();
    await within(panel).findByText("Agreed.");

    expect(
      within(panel).getByRole("textbox", { name: "Edit comment" }),
    ).toHaveDisplayValue(/ Thanks\.$/u);
  });

  it("shows people's comments after posting one while agents' are shown", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(within(whose).getByRole("button", { name: /^Agents/u }));
    await user.type(
      within(panel).getByRole("textbox", { name: "Add a comment" }),
      "Shipping on Friday.",
    );
    await user.click(within(panel).getByRole("button", { name: "Comment" }));

    await expect(
      within(panel).findByText("Shipping on Friday."),
    ).resolves.toBeVisible();
    expect(
      within(whose).getByRole("button", { name: /^People/u }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("posts a comment, and asks for text first", async () => {
    const { user, panel } = await activity();

    await user.click(within(panel).getByRole("button", { name: "Comment" }));
    expect(within(panel).getByRole("alert")).toHaveTextContent(
      "Write a comment first.",
    );

    await user.type(
      within(panel).getByRole("textbox", { name: "Add a comment" }),
      "Looks good.",
    );
    await user.click(within(panel).getByRole("button", { name: "Comment" }));

    await expect(
      within(panel).findByText("Looks good."),
    ).resolves.toBeInTheDocument();
    expect(
      within(panel).getByRole("textbox", { name: "Add a comment" }),
    ).toHaveValue("");
  });

  it("keeps the new comment's text when the post is refused", async () => {
    const { user, panel } = await activity();
    const box = within(panel).getByRole("textbox", { name: "Add a comment" });

    await user.type(box, "Looks good.");
    failNext({ status: 403, path: "/comments", method: "POST" });
    await user.click(within(panel).getByRole("button", { name: "Comment" }));

    await expect(within(panel).findByRole("alert")).resolves.toBeVisible();
    expect(box).toHaveValue("Looks good.");
  });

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

  it("replies to a thread and resolves it", async () => {
    const { user, panel } = await activity();
    const root = article(panel, "Should the stream share");

    await user.click(within(root).getByRole("button", { name: "Reply" }));
    const box = within(panel).getByRole("textbox", { name: "Reply" });

    await user.type(box, "Agreed.");
    await user.click(
      within(formOf(box)).getByRole("button", { name: "Reply" }),
    );
    await within(panel).findByText("Agreed.");

    await user.click(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Resolve thread",
      }),
    );

    await expect(
      within(panel).findByText("Resolved by Ada Kim"),
    ).resolves.toBeInTheDocument();
    await expect(
      within(panel).findByText("resolved a thread"),
    ).resolves.toBeInTheDocument();
  });

  it("edits an own comment, keeping the text after a conflict", async () => {
    const { user, panel } = await activity();
    const own = article(panel, "Proxies buffer responses");

    await user.click(within(own).getByRole("button", { name: "Edit" }));

    const box = within(panel).getByRole("textbox", { name: "Edit comment" });

    await user.type(box, " Thanks.");
    failNext({ status: 409, path: "/comments/", method: "PUT" });
    await user.click(within(panel).getByRole("button", { name: "Save" }));

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this comment while you were working. It has been reloaded with your text kept; save it again.",
    );
    expect(box).toHaveDisplayValue(/ Thanks\.$/u);
    await user.click(within(panel).getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(
        within(panel).queryByRole("textbox", { name: "Edit comment" }),
      ).not.toBeInTheDocument();
    });
  });

  it("refuses to save over an edit made in another tab, and shows it", async () => {
    const { user, panel, services } = await activity();
    const own = article(panel, "Proxies buffer responses");

    await user.click(within(own).getByRole("button", { name: "Edit" }));

    const box = within(panel).getByRole("textbox", { name: "Edit comment" });

    await user.clear(box);
    await user.type(box, "My draft.");

    // Another tab saves first, and this one reads the comments again.
    await send("PUT", `/issues/PLAT-31/comments/${commentId(4)}`, {
      body: "Their edit.",
      version: 1,
    });
    await services.queryClient.refetchQueries({
      queryKey: issueKeys.threads("PLAT-31"),
    });
    await user.click(within(panel).getByRole("button", { name: "Save" }));

    await expect(within(panel).findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this comment while you were working.",
    );
    expect(box).toHaveDisplayValue("My draft.");

    const newer = await within(panel).findByRole("region", {
      name: "The newer comment",
    });

    expect(newer).toHaveTextContent("Their edit.");

    await user.click(within(panel).getByRole("button", { name: "Save" }));

    await expect(within(panel).findByText("My draft.")).resolves.toBeVisible();
    expect(
      within(panel).queryByRole("textbox", { name: "Edit comment" }),
    ).not.toBeInTheDocument();
  });

  it("says when there are no comments, with every choice at none", async () => {
    await renderApp("/issues/PLAT-1");

    const panel = await screen.findByRole("region", { name: "Activity" });

    await expect(
      within(panel).findByText("No comments yet."),
    ).resolves.toBeInTheDocument();
    expect(
      within(panel).getByRole("group", { name: "Whose comments" }),
    ).toHaveTextContent("All0People0Agents0");
  });

  it("hides a comment's actions while it is edited", async () => {
    const { user, panel } = await activity();
    const own = article(panel, "Proxies buffer responses");

    await user.click(within(own).getByRole("button", { name: "Edit" }));

    const editing = articleOf(
      within(panel).getByRole("textbox", { name: "Edit comment" }),
    );

    expect(
      within(editing)
        .getAllByRole("button")
        .map((button) => button.textContent),
    ).toStrictEqual(["Cancel", "Save"]);
  });

  it("lets viewers read, with no way to write", async () => {
    const { panel } = await activity("viewer");

    expect(
      within(panel).getByText("Viewers can read comments but not add them."),
    ).toBeInTheDocument();
    expect(
      within(panel).queryByRole("button", { name: "Reply" }),
    ).not.toBeInTheDocument();
    expect(
      within(panel).queryByRole("textbox", { name: "Add a comment" }),
    ).not.toBeInTheDocument();
  });
});
