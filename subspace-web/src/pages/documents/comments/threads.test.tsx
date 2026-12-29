import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import {
  architectureId,
  launchPrinciplesId,
} from "@/mocks/fixtures/documents.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import {
  box,
  briefPath,
  openComments,
  press,
  said,
  threadOf,
} from "@/test/document-comments.ts";

/** What a thread says, comment by comment. */
async function discussion(text: string) {
  return within(await threadOf(text))
    .getAllByRole("article")
    .map((comment) => comment.lastElementChild?.textContent.trim());
}

const tab = () => screen.getByRole("button", { name: /^Comments/u });

describe("the threads beside a document", () => {
  it("shows every thread in the order of the text, with a count", async () => {
    const { container } = await openComments();
    const list = screen.getByRole("region", { name: "Comments" });

    expect(
      [...list.querySelectorAll("[id^=thread-]")].map(
        (card) => within(card as HTMLElement).getAllByRole("article").length,
      ),
    ).toStrictEqual([2, 1, 2, 2, 1, 1]);
    expect(tab()).toHaveTextContent("Comments9");
    await expect(threadOf(said.sameDay)).resolves.toHaveTextContent(
      "Resolved by Joe Santos",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("answers a thread, and moves to it", async () => {
    await openComments();
    await press(said.role, "Reply");
    expect(box("Reply")).toHaveFocus();
    await userEvent.type(box("Reply"), "Still **one**.");
    await press(said.role, "Reply");
    await screen.findByText("one", { selector: "strong" });
    await expect(discussion(said.role)).resolves.toStrictEqual([
      said.role,
      "Still one.",
    ]);
    expect(screen.queryByRole("textbox", { name: "Reply" })).toBeNull();
    await expect(threadOf(said.role)).resolves.toHaveFocus();
    expect(tab()).toHaveTextContent("Comments10");
  });

  it("puts a reply away, and gives the focus back to its thread", async () => {
    await openComments();
    await press(said.role, "Reply");
    await press(said.role, "Cancel");
    expect(screen.queryByRole("textbox", { name: "Reply" })).toBeNull();
    await expect(threadOf(said.role)).resolves.toHaveFocus();
  });

  it("changes the person's own comments, and no one else's", async () => {
    await openComments();

    const others = within(await threadOf(said.role));

    expect(others.queryByRole("button", { name: "Edit" })).toBeNull();
    await press(said.welcome, "Edit");
    await userEvent.clear(box("Edit comment"));
    await userEvent.type(box("Edit comment"), "Read this first.");
    await press(said.welcome, "Save");

    await expect(threadOf("Read this first.")).resolves.toHaveTextContent(
      "edited",
    );
    expect(screen.queryByText(said.welcome, { exact: false })).toBeNull();
  });

  it("deletes a comment after a question, and keeps the replies to it", async () => {
    await openComments();
    await press(said.role, "Delete");
    await userEvent.click(screen.getByRole("button", { name: "Keep comment" }));
    await press(said.role, "Reply");
    await userEvent.type(box("Reply"), "One role.");
    await press(said.role, "Reply");
    await threadOf("One role.");

    const [first] = within(await threadOf(said.role)).getAllByRole("button", {
      name: "Delete",
    });

    fireEvent.click(first as HTMLElement);
    await userEvent.click(
      screen.getByRole("button", { name: "Delete comment" }),
    );
    await waitFor(async () => {
      await expect(discussion("One role.")).resolves.toStrictEqual([
        "Comment deleted",
        "One role.",
      ]);
    });

    const card = within(await threadOf("One role."));

    // The API takes no reply to a deleted comment, and does not resolve one.
    expect(card.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(card.queryByRole("button", { name: "Resolve thread" })).toBeNull();
  });

  it("resolves a thread, says who did, and opens it again", async () => {
    await openComments();
    await press(said.today, "Resolve thread");

    const card = await threadOf(said.today);

    await within(card).findByText("Resolved by Rui Barros");
    expect(within(card).queryByRole("button", { name: "Reply" })).toBeNull();
    await press(said.today, "Reopen thread");
    await within(card).findByRole("button", { name: "Reply" });
    expect(within(card).queryByText(/^Resolved/u)).toBeNull();
  });

  it("mentions people of the document's project", async () => {
    await openComments();
    await userEvent.type(box(), "Who decides, @jo");
    await userEvent.click(await screen.findByRole("option", { name: /Joe/u }));
    await userEvent.click(screen.getByRole("button", { name: "Comment" }));

    const card = await threadOf("Who decides");

    expect(within(card).getByText("@Joe Santos")).toBeVisible();
  });
});

describe("where a document stands", () => {
  it("has the comments of a document that an initiative holds", async () => {
    await openComments(`/documents/${launchPrinciplesId}`);

    const asked = "Is a message in the product enough";

    await expect(threadOf(asked)).resolves.toHaveTextContent(
      "“We tell integrators about a change before we make it.”",
    );
    expect(
      screen.getByRole("button", { name: /^Comment by Rui Barros/u }),
    ).toBeInTheDocument();
    await press(asked, "Reply");
    await userEvent.type(box("Reply"), "We write.");
    await press(asked, "Reply");
    await expect(threadOf("We write.")).resolves.toBeVisible();
  });

  it("says that there are none yet", async () => {
    await openComments(`/projects/PLAT/documents/${architectureId}`);
    expect(screen.getByText("No comments yet.")).toBeVisible();
    expect(tab()).toHaveTextContent("Comments0");
    expect(box()).toBeVisible();
  });

  it("lets a viewer read, and not write", async () => {
    await openComments(briefPath, { persona: "viewer" });

    const list = within(screen.getByRole("region", { name: "Comments" }));

    expect(
      list.getByText("Viewers can read comments but not add them."),
    ).toBeVisible();
    expect(list.queryByRole("textbox")).toBeNull();
    expect(
      list
        .getAllByRole("button")
        .filter(
          (button) => !button.getAttribute("aria-label")?.startsWith("Show"),
        ),
    ).toStrictEqual([]);
  });

  it("is read-only while the document is archived", async () => {
    replace(webDocumentIds.brief, { archivedAt: "2026-12-04T09:00:00Z" });
    await openComments();

    const list = within(screen.getByRole("region", { name: "Comments" }));

    expect(
      list.getByText("Comments are read-only while the document is archived."),
    ).toBeVisible();
    await expect(threadOf(said.today)).resolves.toBeVisible();
    expect(list.queryByRole("button", { name: "Reply" })).toBeNull();
    expect(list.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});
