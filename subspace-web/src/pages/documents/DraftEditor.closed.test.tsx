import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { replace } from "@/mocks/handlers/document-pages-store.ts";
import { failNext } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const text = "Not saved yet";

const field = () => screen.getByRole("textbox", { name: "Markdown content" });

async function click(name: string) {
  await userEvent.click(await screen.findByRole("button", { name }));
}

/** Opens the editor and counts the saves that it sends. */
async function openEditor() {
  const saves: string[] = [];

  server.use(
    http.put("*/document-drafts/project/*", ({ request }) => {
      saves.push(request.url);
    }),
  );

  const app = await renderApp(`/projects/PLAT/documents/${architectureId}`);

  await click("Edit document");
  await screen.findByRole("textbox", { name: "Markdown content" });

  return { ...app, saves };
}

/** Someone else archives the document or brings it back, and the page reads everything again. */
async function archiveElsewhere(
  { services }: Awaited<ReturnType<typeof renderApp>>,
  archivedAt: string | null,
) {
  replace(architectureId, { archivedAt });
  await act(async () => {
    await services.queryClient.invalidateQueries();
  });
}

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

  it("keeps the text when a save is refused because the right to edit has gone", async () => {
    await openEditor();
    fireEvent.change(field(), { target: { value: text } });
    failNext({ method: "PUT", path: "document-drafts", status: 403 });
    await click("Save draft");
    await screen.findByText("You can no longer edit this document.");
    expect(field()).toHaveValue(text);
    expect(screen.getByRole("button", { name: "Save draft" })).toBeDisabled();
    failNext({ method: "GET", path: "document-drafts", status: 403 });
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
