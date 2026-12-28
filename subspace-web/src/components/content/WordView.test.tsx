import { fireEvent, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { PreviewLoadError } from "@/lib/office/errors.ts";

import { renderContent } from "./content-test-render.tsx";
import {
  OfficeLoadersContext,
  loadWordPreview,
  loadWorkbookReader,
} from "./office-loaders.ts";
import { WordView } from "./WordView.tsx";

import type { OfficeLoaders } from "./office-loaders.ts";

const FILE = {
  kind: "file",
  url: "/api/v1/issues/attachments/00000000-0000-4000-8000-000000000002",
  name: "brief.docx",
  contentType: null,
  sizeBytes: null,
} as const;

function renderWordView(loaders: OfficeLoaders) {
  return renderContent(
    <OfficeLoadersContext value={loaders}>
      <WordView
        item={FILE}
        blob={new Blob(["not a Word file"])}
        title="brief.docx"
        downloading={false}
        onDownload={() => {}}
      />
    </OfficeLoadersContext>,
  );
}

/** Loaders whose first Word load fails, as when the previewer's chunk is missing; counts the loads. */
function failingOnce() {
  const loads = { count: 0 };

  const loaders: OfficeLoaders = {
    loadWordPreview: async () => {
      loads.count += 1;

      if (loads.count === 1) throw new PreviewLoadError(new Error("offline"));

      return loadWordPreview();
    },
    loadWorkbookReader,
  };

  return { loaders, loads };
}

/** The document inside the frame. */
function drawnPage() {
  const { contentDocument } = screen.getByTitle<HTMLIFrameElement>(
    "brief.docx (Word document)",
  );

  if (contentDocument === null) throw new Error("The frame has no document.");

  return contentDocument;
}

describe("WordView", () => {
  it("says it is preparing the document and keeps the frame hidden until drawn", async () => {
    const { promise } = Promise.withResolvers<never>();

    await renderWordView({
      loadWordPreview: async () => promise,
      loadWorkbookReader,
    });

    expect(screen.getByRole("status")).toHaveTextContent(
      "Preparing brief.docx…",
    );
    // The frame stays laid out (it is drawn into) but hidden until ready.
    expect(screen.getByTitle("brief.docx (Word document)")).toHaveClass(
      "invisible",
    );
  });

  it("refuses a file dropped on the document", async () => {
    const { promise } = Promise.withResolvers<never>();

    await renderWordView({
      loadWordPreview: async () => promise,
      loadWorkbookReader,
    });

    const page = drawnPage();
    const files = { dataTransfer: { types: ["Files"] } };

    expect(fireEvent.dragEnter(page, files)).toBe(false);
    expect(fireEvent.drop(page, files)).toBe(false);
  });

  it("offers Try again when the previewer did not load, then reads the same bytes", async () => {
    const user = userEvent.setup();

    const { loaders, loads } = failingOnce();

    await renderWordView(loaders);

    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent("brief.docx didn’t open");
    expect(alert).toHaveTextContent(
      "The preview didn’t load. Check your connection, then try again.",
    );

    await user.click(within(alert).getByRole("button", { name: "Try again" }));

    // The bytes are not a Word file, so the second reading ends on the unreadable card.
    await expect(
      screen.findByText(
        "Subspace couldn't read this file to preview it. Download it to open it in its own app.",
      ),
    ).resolves.toBeVisible();
    expect(loads.count).toBe(2);
  });
});
