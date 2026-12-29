import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import {
  box,
  briefPath,
  briefText,
  commentOn,
  openComments,
  press,
  said,
  threadOf,
} from "@/test/document-comments.ts";
import { selectWords } from "@/test/select-words.ts";

const offer = "Comment on the selected text";

/** The buttons of the marks in the text, by name. */
const marks = () =>
  within(briefText())
    .getAllByRole("button", { name: /^Comment by/u })
    .map((button) => button.getAttribute("aria-label"));

describe("the marks of a document's threads", () => {
  it("are on the passage of each open thread, and on no other", async () => {
    const { container } = await openComments();

    expect(marks()).toStrictEqual([
      "Comment by Rui Barros on “most of those ask for something that we already know”",
      "Comment by Lynx on “The person who runs the team.”",
      "Comment by Jane Adeyemi on “under 8”",
    ]);
    await expect(threadOf(said.measure)).resolves.toHaveTextContent(
      "“support has time for harder questions”From revision 1. This passage is no longer in the text.",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("show their thread when they are pressed", async () => {
    await openComments();

    const card = await threadOf(said.role);

    await userEvent.click(
      within(briefText()).getByText("The person who runs the team."),
    );
    expect(card).toHaveFocus();
    expect(card).toHaveClass("border-primary");
    await expect(threadOf(said.today)).resolves.not.toHaveClass(
      "border-primary",
    );
  });

  it("work from the keyboard, and bring the comments back from the details", async () => {
    const user = userEvent.setup();

    await openComments();

    const card = await threadOf(said.today);

    await user.click(screen.getByRole("button", { name: "Details" }));
    expect(card).not.toBeVisible();
    within(briefText())
      .getByRole("button", { name: /^Comment by Rui Barros/u })
      .focus();
    await user.keyboard("{Enter}");
    expect(card).toBeVisible();
    expect(card).toHaveFocus();
  });

  it("are where a thread's quote leads", async () => {
    await openComments();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Show in the text: “under 8”",
      }),
    );
    expect(
      screen.getByRole("button", {
        name: "Comment by Jane Adeyemi on “under 8”",
      }),
    ).toHaveFocus();
  });

  it("go when the thread is resolved, and come back with it", async () => {
    await openComments();
    await press(said.today, "Resolve thread");
    await waitFor(() => {
      expect(marks()).toHaveLength(2);
    });
    await press(said.today, "Reopen thread");
    await waitFor(() => {
      expect(marks()).toHaveLength(3);
    });
  });

  it("lead to each thread in turn where they overlap", async () => {
    await openComments();
    await commentOn("those", "ask");
    await userEvent.type(box(), "All of them?");
    await userEvent.click(screen.getByRole("button", { name: "Comment" }));

    const mine = await threadOf("All of them?");
    const other = await threadOf(said.today);
    const both = within(briefText()).getByText("those ask");

    await userEvent.click(both);
    expect(other).toHaveFocus();
    await userEvent.click(both);
    expect(mine).toHaveFocus();
    await userEvent.click(both);
    expect(other).toHaveFocus();
  });
});

describe("a comment on a passage", () => {
  it("quotes what was selected, with its Markdown, and is marked at once", async () => {
    await openComments();
    await commentOn("pays", "Wants invoices");
    expect(screen.getByText("“pays. Wants invoices”")).toBeVisible();
    expect(box()).toHaveFocus();
    await userEvent.type(box(), "Which ones?");
    await userEvent.click(screen.getByRole("button", { name: "Comment" }));

    const card = await threadOf("Which ones?");

    expect(card).toHaveFocus();
    expect(box()).toHaveValue("");
    expect(marks()).toContain(
      "Comment by Rui Barros on “pays. Wants invoices”",
    );
  });

  it("can drop its quote, and keeps its text with another one", async () => {
    await openComments();
    await commentOn("The portal");
    await userEvent.type(box(), "Half a thought");
    await commentOn("invoice");
    expect(screen.queryByText("“The portal”")).toBeNull();
    expect(screen.getByText("“invoice”")).toBeVisible();
    expect(box()).toHaveValue("Half a thought");
    await userEvent.click(screen.getByRole("button", { name: "Remove quote" }));
    expect(screen.queryByText("“invoice”")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Comment" }));

    const card = await threadOf("Half a thought");

    expect(within(card).queryByText(/“/u)).toBeNull();
  });

  it("takes another quote in the same box, which can still undo", async () => {
    await openComments();

    const before = box();

    await commentOn("The portal");
    await userEvent.type(before, "Half a thought");
    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    await commentOn("invoice");
    expect(before).toHaveFocus();
    expect(before).toBeVisible();
  });

  it("is on the whole document where the text can't be quoted", async () => {
    replace(webDocumentIds.brief, {
      content: "Before.\n\n```mermaid\ngraph TD; A-->B;\n```\n",
    });
    await openComments();
    selectWords(briefText(), "Rendering", "diagram");
    expect(screen.getByText("This can’t be quoted.")).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Comment on the document" }),
    );
    expect(box()).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Remove quote" })).toBeNull();
  });

  it("is not offered once nothing is selected", async () => {
    await openComments();
    selectWords(briefText(), "invoice");
    expect(screen.getByRole("button", { name: offer })).toBeVisible();
    await userEvent.click(box());
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: offer })).toBeNull();
    });
  });

  it("is offered again for what the keyboard selects next", async () => {
    await openComments();
    await commentOn("The portal");
    selectWords(briefText(), "invoice");
    expect(screen.getByRole("button", { name: offer })).toBeVisible();
  });

  it("quotes all of what the keyboard selected when the browser is late to tell of it", async () => {
    await openComments();
    selectWords(briefText(), "The portal");

    globalThis.addEventListener(
      "selectionchange",
      (event) => {
        event.stopImmediatePropagation();
      },
      { capture: true, once: true },
    );
    selectWords(briefText(), "The portal shows");

    const button = screen.getByRole("button", { name: offer });

    // Focus itself would clear the selection in jsdom, as no browser does.
    fireEvent.focusIn(button);
    fireEvent.click(button);
    expect(screen.getByText("“The portal shows”")).toBeVisible();
  });

  it("is only for the latest revision", async () => {
    await openComments(`${briefPath}?revision=1`);

    const text = await screen.findByRole("article", {
      name: "Customer portal brief",
    });

    expect(within(text).queryByRole("button")).toBeNull();
    selectWords(text, "support has time");
    expect(screen.queryByRole("button", { name: offer })).toBeNull();
    await expect(threadOf(said.today)).resolves.toHaveTextContent(
      "“most of those ask",
    );
    await expect(threadOf(said.measure)).resolves.toHaveTextContent(
      "This passage is no longer in the text.",
    );
    expect(box()).toBeVisible();
  });
});
