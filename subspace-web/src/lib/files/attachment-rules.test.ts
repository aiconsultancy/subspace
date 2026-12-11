import { describe, expect, it } from "vitest";

import {
  attachmentRefusal,
  attachmentType,
  maxAttachmentBytes,
  pastedFileName,
} from "./attachment-rules.ts";

describe("attachment rules", () => {
  it("names the type the API expects from the extension, in any case", () => {
    expect(attachmentType("budget.XLSX")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(attachmentType("notes.md")).toBe("text/markdown");
    expect(attachmentType("photo.jpeg")).toBe("image/jpeg");
    expect(attachmentType("legacy.xls")).toBeUndefined();
    expect(attachmentType("no-extension")).toBeUndefined();
  });

  it("takes a file the API takes", () => {
    expect(attachmentRefusal({ name: "review.pdf", size: 2048 })).toBeNull();
    expect(
      attachmentRefusal({ name: "big.png", size: maxAttachmentBytes }),
    ).toBeNull();
  });

  it("says why it refuses a type, a size, an empty file or a name", () => {
    expect(attachmentRefusal({ name: "archive.zip", size: 10 })).toMatch(
      /^Issues take images, PDF, Word, Excel/u,
    );
    expect(
      attachmentRefusal({ name: "big.png", size: maxAttachmentBytes + 1 }),
    ).toBe("This file is too big: issue files can be up to 9.5 MB.");
    expect(attachmentRefusal({ name: "empty.txt", size: 0 })).toBe(
      "This file is empty.",
    );
    expect(
      attachmentRefusal({ name: `${"a".repeat(197)}.pdf`, size: 1 }),
    ).toMatch(/^Rename the file first/u);
    expect(attachmentRefusal({ name: " spaced.pdf", size: 1 })).toMatch(
      /^Rename the file first/u,
    );
  });

  it("dates a pasted screenshot and keeps a copied file's name", () => {
    const now = new Date("2026-12-11T10:45:00Z");

    expect(pastedFileName("image.png", now)).toBe(
      "screenshot-2026-12-11-104500.png",
    );
    expect(pastedFileName("budget.xlsx", now)).toBe("budget.xlsx");
  });
});
