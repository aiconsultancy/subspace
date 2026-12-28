import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { replace } from "@/mocks/handlers/documents-store.ts";
import { failNext } from "@/mocks/state.ts";
import {
  archiveElsewhere,
  click,
  draftCalls,
  field,
  openEditor,
  write,
} from "@/test/draft-editor.ts";
import { holdNextRequest } from "@/test/hold-request.ts";
import { server } from "@/test/msw-server.ts";

const text = "Not saved yet";

describe("an editor that is open when editing ends", () => {
  it("keeps the text to copy, and saves nothing, once someone archives the document", async () => {
    const app = await openEditor();

    fireEvent.change(field(), { target: { value: text } });
    await archiveElsewhere(app, "2026-12-01T09:00:00Z");

    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent(
      "This document was archived.Changes can no longer be saved. Copy your text before you close the editor.",
    );
    expect(field()).toHaveValue(text);
    expect(field()).toHaveAttribute("readonly");
    await expect(axe(app.container)).resolves.toHaveNoViolations();
    expect(app.saves).toStrictEqual([]);
  });

  it("says so as soon as a save is refused, without waiting for the page to be read again", async () => {
    await openEditor();
    fireEvent.change(field(), { target: { value: text } });
    replace(architectureId, { archivedAt: "2026-12-01T09:00:00Z" });
    await click("Save draft");
    await screen.findByText("This document was archived.");
    expect(field()).toHaveValue(text);
  });

  it("offers no save, publication or discard then, and asks before it closes", async () => {
    const app = await openEditor();

    fireEvent.change(field(), { target: { value: text } });
    await archiveElsewhere(app, "2026-12-01T09:00:00Z");
    await screen.findByText("This document was archived.");

    for (const name of ["Save draft", "Publish revision", "Discard draft"])
      expect(screen.getByRole("button", { name })).toBeDisabled();

    await click("Close editor");
    await click("Leave");
    await screen.findByText("This document is archived.");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("saves the text after all when the document comes back", async () => {
    const app = await openEditor();

    fireEvent.change(field(), { target: { value: text } });
    await archiveElsewhere(app, "2026-12-01T09:00:00Z");
    await screen.findByText("This document was archived.");
    await archiveElsewhere(app, null);
    await waitFor(() => {
      expect(screen.queryByText("This document was archived.")).toBeNull();
    });
    expect(field()).toHaveValue(text);
    await screen.findByText("Saved privately");
    expect(app.saves).toHaveLength(1);
  });

  it("saves again when the document comes back after a save was refused", async () => {
    const app = await openEditor();

    await write("The first line");
    await screen.findByText("Saved privately");
    replace(architectureId, { archivedAt: "2026-12-01T09:00:00Z" });
    await write(text);
    await screen.findByText("This document was archived.");

    const read = holdNextRequest("*/document-drafts/project/*", "get");
    const calls = draftCalls();

    await archiveElsewhere(app, null, false);
    await waitFor(() => {
      expect(calls).toStrictEqual(["GET"]);
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    read.release();
    await screen.findByText("Saved privately");
    expect(field()).toHaveValue(text);
    expect(calls).toStrictEqual(["GET", "PUT"]);
  });

  it("says so once when the person may not edit the document that came back", async () => {
    const app = await openEditor();

    replace(architectureId, { archivedAt: "2026-12-01T09:00:00Z" });
    await write(text);
    await screen.findByText("This document was archived.");

    const calls = draftCalls();

    failNext({ method: "GET", path: "document-drafts", status: 403 });
    await archiveElsewhere(app, null, false);
    await screen.findByText("You can no longer edit this document.");
    // Reading the page again, as it does every minute, asks no more.
    await archiveElsewhere(app, null, false);
    expect(field()).toHaveValue(text);
    expect(calls).toStrictEqual(["GET"]);
  });

  it("does not try a refused save again by itself", async () => {
    await openEditor();

    const calls = draftCalls();

    failNext({ method: "PUT", path: "document-drafts", status: 403 });
    await write(text);
    await screen.findByText("Autosave paused");
    await waitFor(() => {
      expect(calls).toStrictEqual(["PUT", "GET"]);
    });
    await click("Save draft");
    await screen.findByText("Saved privately");
    expect(calls).toStrictEqual(["PUT", "GET", "PUT"]);
  });

  it("keeps the text when a save is refused because the right to edit has gone", async () => {
    await openEditor();
    fireEvent.change(field(), { target: { value: text } });
    failNext({ method: "PUT", path: "document-drafts", status: 403 });
    failNext({ method: "GET", path: "document-drafts", status: 403 });
    await click("Save draft");
    await screen.findByText("You can no longer edit this document.");
    expect(field()).toHaveValue(text);
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    await click("Close editor");
    await click("Leave");
    await screen.findByText(/Editing is unavailable/u);
    expect(screen.queryByRole("button", { name: "Edit document" })).toBeNull();
  });

  it("closes with the session, as before", async () => {
    const { services } = await openEditor();

    fireEvent.change(field(), { target: { value: text } });
    server.use(
      http.get(`*/api/v1/documents/${architectureId}`, async () => {
        await delay(50);
      }),
    );
    act(() => {
      services.accessResets.run();
    });
    await waitFor(() => {
      expect(screen.queryByText(text)).toBeNull();
    });
    expect(
      screen.queryByRole("textbox", { name: "Markdown content" }),
    ).toBeNull();
  });
});
