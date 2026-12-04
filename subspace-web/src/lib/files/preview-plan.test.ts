import { describe, expect, it } from "vitest";

import { DOCX_TYPE, XLSX_TYPE } from "./file-kind.ts";
import {
  OFFICE_PREVIEW_MAX_BYTES,
  PREVIEW_CARD_MESSAGES,
  TEXT_PREVIEW_MAX_BYTES,
  THUMBNAIL_MAX_BYTES,
  canThumbnail,
  choosePreview,
  isPreviewable,
  planPreview,
} from "./preview-plan.ts";

import type { ServedFile } from "./preview-plan.ts";

const pdfBytes = new TextEncoder().encode("%PDF-1.4");
const zipBytes = Uint8Array.of(80, 75, 3, 4, 0);
const textBytes = new TextEncoder().encode("hello");

function served(overrides: Partial<ServedFile>): ServedFile {
  return {
    contentType: null,
    fileName: "file",
    sizeBytes: 100,
    leadingBytes: textBytes,
    ...overrides,
  };
}

describe("limits", () => {
  it("match the viewer's documented limits", () => {
    expect(THUMBNAIL_MAX_BYTES).toBe(3 * 1024 * 1024);
    expect(TEXT_PREVIEW_MAX_BYTES).toBe(512 * 1024);
    expect(OFFICE_PREVIEW_MAX_BYTES).toBe(15 * 1024 * 1024);
  });
});

describe("planPreview", () => {
  it("fetches files whose type is not known yet", () => {
    expect(
      planPreview({
        contentType: null,
        fileName: "link text",
        sizeBytes: null,
      }),
    ).toStrictEqual({
      fetch: true,
    });
  });

  it("goes straight to a card for a known type the viewer cannot show", () => {
    expect(
      planPreview({
        contentType: "application/zip",
        fileName: "a.zip",
        sizeBytes: 10,
      }),
    ).toStrictEqual({ fetch: false, reason: "unsupported" });
    expect(
      planPreview({
        contentType: "application/msword",
        fileName: "a.doc",
        sizeBytes: 10,
      }),
    ).toStrictEqual({ fetch: false, reason: "unsupported" });
  });

  it("goes straight to the too-big card for an Office file past the limit", () => {
    expect(
      planPreview({
        contentType: XLSX_TYPE,
        fileName: "a.xlsx",
        sizeBytes: OFFICE_PREVIEW_MAX_BYTES + 1,
      }),
    ).toStrictEqual({ fetch: false, reason: "too-big" });
    expect(
      planPreview({
        contentType: XLSX_TYPE,
        fileName: "a.xlsx",
        sizeBytes: OFFICE_PREVIEW_MAX_BYTES,
      }),
    ).toStrictEqual({ fetch: true });
  });

  it("knows what may preview", () => {
    expect(isPreviewable("image/png", "a.png")).toBe(true);
    expect(isPreviewable("text/plain", "a.txt")).toBe(true);
    expect(isPreviewable(DOCX_TYPE, "a")).toBe(true);
    expect(isPreviewable("application/vnd.ms-powerpoint", "a.ppt")).toBe(false);
  });
});

describe("choosePreview", () => {
  it("shows images only when the type says image", () => {
    expect(
      choosePreview(served({ contentType: "image/jpg", fileName: "a.jpg" })),
    ).toStrictEqual({
      kind: "image",
      contentType: "image/jpeg",
      svg: false,
    });
    expect(
      choosePreview(
        served({
          contentType: "application/octet-stream",
          fileName: "shot.png",
        }),
      ),
    ).toStrictEqual({ kind: "card", reason: "unsupported" });
  });

  it("marks SVG so it shows through a data URL", () => {
    expect(
      choosePreview(
        served({
          contentType: "image/svg+xml; charset=utf-8",
          fileName: "a.svg",
        }),
      ),
    ).toStrictEqual({ kind: "image", contentType: "image/svg+xml", svg: true });
  });

  it("shows a PDF only when its bytes start like one", () => {
    expect(
      choosePreview(
        served({ contentType: "application/pdf", leadingBytes: pdfBytes }),
      ),
    ).toStrictEqual({ kind: "pdf" });
    expect(
      choosePreview(
        served({ contentType: "application/pdf", leadingBytes: textBytes }),
      ),
    ).toStrictEqual({ kind: "card", reason: "unsupported" });
    expect(
      choosePreview(served({ fileName: "plan.pdf", leadingBytes: pdfBytes })),
    ).toStrictEqual({
      kind: "pdf",
    });
  });

  it("gives a card where the browser has no PDF viewer", () => {
    expect(
      choosePreview(
        served({
          contentType: "application/pdf",
          leadingBytes: pdfBytes,
          pdfViewerEnabled: false,
        }),
      ),
    ).toStrictEqual({ kind: "card", reason: "no-pdf-viewer" });
    expect(
      choosePreview(
        served({
          contentType: "application/pdf",
          leadingBytes: pdfBytes,
          pdfViewerEnabled: true,
        }),
      ),
    ).toStrictEqual({ kind: "pdf" });
  });

  it("previews Word and Excel packages within the limit", () => {
    expect(
      choosePreview(served({ contentType: DOCX_TYPE, leadingBytes: zipBytes })),
    ).toStrictEqual({
      kind: "docx",
    });
    expect(
      choosePreview(served({ fileName: "a.xlsx", leadingBytes: zipBytes })),
    ).toStrictEqual({
      kind: "xlsx",
    });
    expect(
      choosePreview(
        served({
          contentType: XLSX_TYPE,
          leadingBytes: zipBytes,
          sizeBytes: OFFICE_PREVIEW_MAX_BYTES + 1,
        }),
      ),
    ).toStrictEqual({ kind: "card", reason: "too-big" });
    expect(
      choosePreview(
        served({ contentType: DOCX_TYPE, leadingBytes: textBytes }),
      ),
    ).toStrictEqual({
      kind: "card",
      reason: "unreadable",
    });
  });

  it("leaves legacy Office formats and slides on the card", () => {
    expect(choosePreview(served({ fileName: "old.doc" }))).toStrictEqual({
      kind: "card",
      reason: "unsupported",
    });
    expect(
      choosePreview(served({ fileName: "deck.pptx", leadingBytes: zipBytes })),
    ).toStrictEqual({
      kind: "card",
      reason: "unsupported",
    });
  });

  it("shows text and Markdown, and says when they are cut", () => {
    expect(choosePreview(served({ fileName: "a.log" }))).toStrictEqual({
      kind: "text",
      truncated: false,
    });
    expect(
      choosePreview(
        served({
          contentType: "text/markdown",
          sizeBytes: TEXT_PREVIEW_MAX_BYTES + 1,
        }),
      ),
    ).toStrictEqual({ kind: "markdown", truncated: true });
  });

  it("lets the served name decide for a linked file", () => {
    expect(
      choosePreview(
        served({ contentType: "text/plain", fileName: "notes.md" }),
      ),
    ).toStrictEqual({
      kind: "markdown",
      truncated: false,
    });
  });

  it("gives the unsupported card for anything else", () => {
    expect(choosePreview(served({ fileName: "tool.exe" }))).toStrictEqual({
      kind: "card",
      reason: "unsupported",
    });
  });
});

describe("canThumbnail", () => {
  it("fetches only images of a known size within the limit", () => {
    expect(canThumbnail("image/png", THUMBNAIL_MAX_BYTES)).toBe(true);
    expect(canThumbnail("image/png", THUMBNAIL_MAX_BYTES + 1)).toBe(false);
    expect(canThumbnail("image/png", null)).toBe(false);
    expect(canThumbnail("application/pdf", 10)).toBe(false);
  });
});

describe("PREVIEW_CARD_MESSAGES", () => {
  it("has a message for every reason", () => {
    expect(Object.keys(PREVIEW_CARD_MESSAGES).toSorted()).toStrictEqual([
      "no-pdf-viewer",
      "too-big",
      "unreadable",
      "unsupported",
    ]);
  });
});
