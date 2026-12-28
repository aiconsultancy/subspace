import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueDocumentIds } from "@/mocks/fixtures/documents.ts";
import {
  click,
  draftCalls,
  field,
  openEditor,
  write,
} from "@/test/draft-editor.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { server } from "@/test/msw-server.ts";

const text = "Not saved yet";
const document = "*/api/v1/documents/:reference";
const draft = "*/document-drafts/*/*";

const editor = () =>
  screen.queryByRole("textbox", { name: "Markdown content" });

/** Opens the editor and types; `changeAccess` then changes the person's access before that is saved. */
async function startWriting(path?: string) {
  const app = await openEditor(path);

  fireEvent.change(field(), { target: { value: text } });

  return {
    ...app,
    changeAccess: () => {
      act(() => {
        app.services.live.announceAccessChanged();
      });
    },
  };
}

/** Holds every GET of `path` until the returned function is called. */
function hold(path: string) {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http.get(path, async () => {
      await promise;
    }),
  );

  return () => {
    resolve(undefined);
  };
}

/** Refuses every GET of `path` from now on. */
function refuse(path: string, status: number) {
  server.use(http.get(path, () => HttpResponse.json({}, { status })));
}

describe("an open editor when the person's access changes", () => {
  it("shows nothing until the document has been read again, and then its text, which saves", async () => {
    const { changeAccess } = await startWriting();
    const release = hold(document);
    const calls = draftCalls();

    changeAccess();
    await screen.findByText("Loading the document");
    // Longer than the editor waits before it saves by itself.
    await act(async () => {
      await delay(1200);
    });
    expect(editor()).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
      /^Document$/u,
    );
    expect(calls).not.toContain("PUT");
    release();
    await screen.findByText("Saved privately");
    expect(field()).toHaveValue(text);
  });

  it("gives the keyboard back to the text when it shows again", async () => {
    const { changeAccess } = await startWriting();
    const release = hold(document);
    const text = field();

    text.focus();
    changeAccess();
    await screen.findByText("Loading the document");
    // As a browser does with a field that is hidden.
    text.blur();
    release();
    await waitFor(() => {
      expect(editor()).toHaveFocus();
    });
  });

  it.each([
    ["its key", "/documents/PLAT-DOC-4"],
    ["its ID", `/documents/${issueDocumentIds.platDoc4}`],
  ])("keeps the text of an issue's document opened by %s", async (_, path) => {
    const { changeAccess } = await startWriting(path);
    const release = hold("*/api/v1/issues/:reference");

    changeAccess();
    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    await waitFor(() => {
      expect(editor()).toHaveValue(text);
    });
    // Whether the person may edit it depends on its issue, not read yet.
    expect(screen.queryByText(/no longer/u)).toBeNull();
    release();
    await screen.findByText("Saved privately");
  });

  it("does not take an issue that can't be read for a lost right to edit", async () => {
    const { changeAccess, services } = await startWriting(
      "/documents/PLAT-DOC-4",
    );

    server.use(
      http.get("*/api/v1/issues/:reference", () => HttpResponse.error()),
    );
    // As the API answers when it is asked without the issue's project.
    refuse(draft, 404);
    changeAccess();
    await waitFor(() => {
      expect(editor()).toBeNull();
    });
    await waitFor(() => {
      expect(editor()).toHaveValue(text);
    });
    await click("Refresh");
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(screen.queryByText(/no longer/u)).toBeNull();
    server.resetHandlers();
    await click("Refresh");
    await screen.findByText("Saved privately");
    expect(field()).toHaveValue(text);
  });

  it("offers to read a draft again that did not load, and then saves", async () => {
    const { changeAccess } = await startWriting();

    server.use(http.get(draft, () => HttpResponse.error()));
    changeAccess();
    await screen.findByText(/^Check the latest revision/u);
    expect(field()).toHaveValue(text);
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    server.resetHandlers();
    await click("Refresh");
    await screen.findByText("Saved privately");
    expect(field()).toHaveValue(text);
  });

  it("takes a question about the draft away with the text", async () => {
    const { changeAccess } = await startWriting();

    await click("Discard draft");
    await screen.findByRole("alertdialog");
    server.use(http.get(document, () => HttpResponse.error()));
    changeAccess();
    await screen.findByRole("heading", { name: "Cannot reach Subspace" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("takes a save that was on its way for this tab's own", async () => {
    const { changeAccess } = await startWriting();

    await screen.findByText("Saved privately");

    const held = holdNextRequest(draft, "put");

    await write("The next line");
    changeAccess();
    await waitFor(() => {
      expect(editor()).toHaveValue("The next line");
    });
    held.release();
    await screen.findByText("Saved privately");
    expect(screen.queryByText(/changed in another tab/u)).toBeNull();
  });

  it("is read-only when the person may no longer edit the document", async () => {
    const { changeAccess } = await startWriting();

    refuse(draft, 403);
    changeAccess();
    await screen.findByText("You can no longer edit this document.");
    expect(field()).toHaveValue(text);
  });

  it("forgets the text when the person may no longer read the document", async () => {
    const { changeAccess, services } = await startWriting();

    refuse(document, 404);
    changeAccess();
    await screen.findByRole("heading", { name: "Document not found" });
    server.resetHandlers();
    await act(async () => {
      await services.queryClient.invalidateQueries();
    });
    await screen.findByRole("article", { name: "Platform API architecture" });
    expect(editor()).toBeNull();
  });

  it("keeps the text while the document can't be read, and asks before it is left", async () => {
    const { changeAccess } = await startWriting();

    server.use(http.get(document, () => HttpResponse.error()));
    changeAccess();
    await screen.findByRole("heading", { name: "Cannot reach Subspace" });
    expect(editor()).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Projects" }));
    await click("Keep editing");
    server.resetHandlers();
    await click("Try again");
    await waitFor(() => {
      expect(editor()).toHaveValue(text);
    });
  });
});

describe("an open editor when the session ends", () => {
  it("closes on sign-out", async () => {
    const { services } = await startWriting();

    await act(async () => {
      await services.auth.signOut();
    });
    await waitFor(() => {
      expect(screen.queryByDisplayValue(text)).toBeNull();
    });
  });

  it("forgets the text when somebody else signs in", async () => {
    const { services } = await startWriting();

    await act(async () => {
      await services.auth.signIn("dev", "/", {
        kind: "dev",
        name: "Someone Else",
      });
    });
    await screen.findByRole("article", { name: "Platform API architecture" });
    expect(screen.queryByDisplayValue(text)).toBeNull();
  });
});
