import { describe, expect, it } from "vitest";

import {
  attachmentPolicy,
  attachmentType,
  checkAttachment,
  evidenceScreenshotPolicy,
  pastedFileName,
} from "./attachment-rules.ts";

/** Why the rules refuse a file, or null when they take it. */
function refusalOf(file: { readonly name: string; readonly size: number }) {
  const check = checkAttachment(file);

  return check.accepted ? null : check.refusal;
}

describe("attachment rules", () => {
  it("names the type the API expects from the extension, in any case", () => {
    expect(attachmentType("budget.XLSX")).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(attachmentType("notes.md")).toBe("text/markdown");
    expect(attachmentType("photo.jpeg")).toBe("image/jpeg");
    expect(
      ["legacy.xls", "no-extension", "check.__proto__"].map((name) =>
        attachmentType(name),
      ),
    ).toStrictEqual([undefined, undefined, undefined]);
  });

  it("takes a file the API takes, with the type to send it as", () => {
    expect(checkAttachment({ name: "review.pdf", size: 2048 })).toStrictEqual({
      accepted: true,
      type: "application/pdf",
    });
    expect(
      checkAttachment({ name: "big.png", size: attachmentPolicy.maxBytes }),
    ).toStrictEqual({ accepted: true, type: "image/png" });
  });

  it("says why it refuses a type, a size, an empty file or a name", () => {
    expect(refusalOf({ name: "archive.zip", size: 10 })).toMatch(
      /^Issues take images, PDF, Word, Excel/u,
    );
    expect(
      refusalOf({ name: "big.png", size: attachmentPolicy.maxBytes + 1 }),
    ).toBe("This file is too big: issue files can be up to 9.5 MB.");
    expect(refusalOf({ name: "empty.txt", size: 0 })).toBe(
      "This file is empty.",
    );
    expect(refusalOf({ name: `${"a".repeat(197)}.pdf`, size: 1 })).toMatch(
      /^Rename the file first/u,
    );
    expect(refusalOf({ name: " spaced.pdf", size: 1 })).toMatch(
      /^Rename the file first/u,
    );
  });

  it("takes only evidence image formats and applies the image size limit", () => {
    for (const [name, type] of [
      ["check.png", "image/png"],
      ["check.jpeg", "image/jpeg"],
      ["check.gif", "image/gif"],
      ["check.webp", "image/webp"],
    ] as const) {
      expect(
        checkAttachment(
          { name, size: evidenceScreenshotPolicy.maxBytes },
          evidenceScreenshotPolicy,
        ),
      ).toStrictEqual({ accepted: true, type });
    }

    expect(
      checkAttachment(
        { name: "check.png", size: evidenceScreenshotPolicy.maxBytes + 1 },
        evidenceScreenshotPolicy,
      ),
    ).toMatchObject({ accepted: false });
    expect(
      checkAttachment(
        { name: "check.pdf", size: 10 },
        evidenceScreenshotPolicy,
      ),
    ).toMatchObject({ accepted: false });
  });

  it("dates a pasted screenshot and keeps a copied file's name", () => {
    const now = new Date("2026-12-11T10:45:00Z");

    expect(pastedFileName("image.png", now)).toBe(
      "screenshot-2026-12-11-104500.png",
    );
    expect(pastedFileName("budget.xlsx", now)).toBe("budget.xlsx");
  });
});
