import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import {
  answerDocument,
  box,
  briefPath,
  changeElsewhere,
  commentOn,
  openComments,
  openLoading,
  press,
  said,
  threadOf,
} from "@/test/document-comments.ts";
import { holdNextRequest, holdReads } from "@/test/hold-request.ts";
import { server } from "@/test/msw-server.ts";
import { goOffline } from "@/test/offline.ts";

const sent = `*/api/v1/documents/${webDocumentIds.brief}/comments`;
const post = { method: "POST", path: "/comments" } as const;

const send = async () =>
  userEvent.click(screen.getByRole("button", { name: "Comment" }));

/** The page reads everything again, as it does after a while. */
async function readAgain({
  services,
}: Awaited<ReturnType<typeof openComments>>) {
  await act(async () => {
    await services.queryClient.invalidateQueries();
  });
}

describe("a comment that was not saved", () => {
  it("keeps its text and its quote after a refusal, and can be sent again", async () => {
    await openComments();
    await commentOn("a receipt");
    await userEvent.type(box(), "Which ones?");
    failNext({ ...post, status: 403 });
    await send();
    await expect(screen.findByRole("alert")).resolves.toBeVisible();
    expect(box()).toHaveValue("Which ones?");
    expect(screen.getByText("“a receipt”")).toBeVisible();
    await send();
    await expect(threadOf("Which ones?")).resolves.toHaveTextContent(
      "“a receipt”",
    );
  });

  it("keeps its text while there is no network", async () => {
    await openComments();
    await press(said.role, "Reply");
    await userEvent.type(box("Reply"), "One role.");
    goOffline();
    await press(said.role, "Reply");

    const card = within(await threadOf(said.role));

    await expect(card.findByRole("alert")).resolves.toHaveTextContent(
      /connection/iu,
    );
    expect(box("Reply")).toHaveValue("One role.");
    expect(card.getByRole("button", { name: "Reply" })).toBeEnabled();
  });

  it("is saved over someone else's change only when the person says so again", async () => {
    await openComments();
    await press(said.welcome, "Edit");
    await userEvent.clear(box("Edit comment"));
    await userEvent.type(box("Edit comment"), "Mine");
    changeElsewhere(said.welcome, { body: "Changed in another tab." });
    await press(said.welcome, "Save");

    const card = within(await threadOf("Changed in another tab."));

    expect(card.getByRole("alert")).toHaveTextContent(
      "Someone else changed this comment while you were working.",
    );
    expect(box("Edit comment")).toHaveValue("Mine");
    await press("Changed in another tab.", "Save");
    await waitFor(() => {
      expect(screen.queryByText("Changed in another tab.")).toBeNull();
    });
    await expect(threadOf("Mine")).resolves.toBeVisible();
  });

  it("keeps the reply to a comment that was deleted in the meantime", async () => {
    await openComments();
    await press(said.role, "Reply");
    await userEvent.type(box("Reply"), "One role.");

    const card = within(await threadOf(said.role));

    changeElsewhere(said.role, { body: "", deletedAt: "2026-12-04T09:00:00Z" });
    await press(said.role, "Reply");
    await expect(card.findByRole("alert")).resolves.toHaveTextContent(
      "This comment isn’t available.",
    );
    await card.findByText("Comment deleted");
    expect(box("Reply")).toHaveValue("One role.");
  });
});

describe("a comment on its way", () => {
  it("stays as it was sent, and is not sent twice", async () => {
    await openComments();
    await userEvent.type(box(), "First");

    const request = holdNextRequest(sent);

    await send();
    expect(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
    await userEvent.type(box(), " and second");
    expect(box()).toHaveValue("First");
    expect(box()).toHaveFocus();
    request.release();
    await screen.findByText("First", { selector: "p" });
    expect(box()).toHaveValue("");
    await userEvent.type(box(), "Second");
    expect(box()).toHaveValue("Second");
  });

  it("is done once it is saved, before the page has read the comments again", async () => {
    await openComments();
    holdReads(sent);
    await userEvent.type(box(), "First");
    await send();

    const first = await screen.findByText("First", { selector: "p" });

    expect(first.closest("[id^=thread-]")).toHaveFocus();
    expect(box()).toHaveValue("");
    await press(said.welcome, "Edit");
    await userEvent.type(box("Edit comment"), " Read it.");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => {
      expect(screen.queryByRole("textbox", { name: /^Edit/u })).toBeNull();
    });
    await expect(threadOf("Read it.")).resolves.toHaveFocus();

    const card = within(await threadOf("Read it."));
    const remove = card.getByRole("button", { name: "Delete" });

    await userEvent.click(remove);

    const request = holdNextRequest(`${sent}/:id/delete`);

    await userEvent.click(
      screen.getByRole("button", { name: "Delete comment" }),
    );
    // The question gives it back to the button, which goes with the text.
    await waitFor(() => {
      expect(remove).toHaveFocus();
    });
    request.release();

    const deleted = await screen.findByText("Comment deleted");

    expect(deleted.closest("[id^=thread-]")).toHaveFocus();
  });

  it("shows when the comments were still loading", async () => {
    const release = holdReads(`${sent}/:id/replies`);

    await openLoading();
    await userEvent.type(box(), "Early");
    await send();
    await waitFor(() => {
      expect(box()).toHaveValue("");
    });
    release();
    await expect(threadOf("Early")).resolves.toBeVisible();
  });

  it("leaves the focus where the person took it while a thread was resolved", async () => {
    await openComments();

    const request = holdNextRequest(`${sent}/:id/resolution`, "put");

    await press(said.welcome, "Resolve thread");

    const edit = within(await threadOf(said.welcome)).getByRole("button", {
      name: "Edit",
    });

    edit.focus();
    request.release();
    await screen.findByRole("button", { name: "Reopen thread" });
    expect(edit).toHaveFocus();
  });

  it("says how it went when the person looks again after the details", async () => {
    await openComments();
    await userEvent.type(box(), "Sent");
    failNext({ ...post, status: 403 });

    const request = holdNextRequest(sent);

    await send();
    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    request.release();
    await userEvent.click(screen.getByRole("button", { name: /^Comments/u }));
    await expect(screen.findByRole("alert")).resolves.toBeVisible();
    expect(box()).toHaveValue("Sent");
  });

  it("says how it went when the person comes back to the document", async () => {
    const { router } = await openComments();

    await userEvent.type(box(), "Sent");
    failNext({ ...post, status: 403 });

    const request = holdNextRequest(sent);

    await send();
    await act(async () => router.navigate({ to: "/projects" }));
    request.release();
    await act(async () => router.navigate({ to: briefPath }));
    await screen.findByRole("region", { name: "Comments" });
    await expect(screen.findByRole("alert")).resolves.toBeVisible();
    expect(box()).toHaveValue("Sent");
  });
});

describe("a comment that is not finished", () => {
  it("is apart from a reply and an edit in the same thread", async () => {
    await openComments();
    await userEvent.type(box(), "About all of it");
    await press(said.welcome, "Reply");
    await userEvent.type(box("Reply"), "A reply");
    await press(said.welcome, "Edit");
    await userEvent.type(box("Edit comment"), " An edit");
    expect(box()).toHaveValue("About all of it");
    expect(box("Reply")).toHaveValue("A reply");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await expect(threadOf("An edit")).resolves.toHaveTextContent(said.welcome);
  });

  it("stays through a change of access", async () => {
    const { services } = await openComments();

    await commentOn("a receipt");
    await userEvent.type(box(), "Half a thought");
    act(() => {
      services.live.announceAccessChanged();
    });
    await waitFor(() => {
      expect(screen.queryByRole("textbox")).toBeNull();
    });
    await screen.findByRole("textbox", { name: "Add a comment" });
    expect(box()).toHaveValue("Half a thought");
    expect(screen.getByText("“a receipt”")).toBeVisible();
  });

  it("can be copied, and not sent, once the document is archived", async () => {
    const app = await openComments();

    await userEvent.type(box(), "Half a thought");
    replace(webDocumentIds.brief, { archivedAt: "2026-12-04T09:00:00Z" });
    await readAgain(app);
    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "Comments are read-only while the document is archived. Copy your text before you close it.",
    );
    expect(box()).toHaveValue("Half a thought");
    expect(screen.queryByText(/^Select text to comment/u)).toBeNull();
    expect(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("is sent after all when the document comes back", async () => {
    const app = await openComments();

    await press(said.role, "Reply");
    await userEvent.type(box("Reply"), "One role.");
    replace(webDocumentIds.brief, { archivedAt: "2026-12-04T09:00:00Z" });
    await press(said.role, "Reply");
    await screen.findByText(/Copy your text/u);
    replace(webDocumentIds.brief, { archivedAt: null });
    await readAgain(app);
    await waitFor(() => {
      expect(screen.queryByText(/Copy your text/u)).toBeNull();
    });
    // Not even the refusal that said so first.
    expect(screen.queryByRole("alert")).toBeNull();
    await press(said.role, "Reply");
    await expect(threadOf("One role.")).resolves.toBeVisible();
  });

  it("is hidden with the document from someone who may no longer read it, until they may again", async () => {
    const { router, services } = await openComments();

    await userEvent.type(box(), "Half a thought");
    answerDocument(webDocumentIds.brief, {}, { status: 404 });
    act(() => {
      services.live.announceAccessChanged();
    });
    await screen.findByRole("alert");
    expect(screen.queryByText(said.role)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    server.resetHandlers();
    await userEvent.click(screen.getByRole("link", { name: "Projects" }));
    await act(async () => router.navigate({ to: briefPath }));
    await screen.findByRole("textbox", { name: "Add a comment" });
    expect(box()).toHaveValue("Half a thought");
  });
});
