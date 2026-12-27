import { describe, expect, it } from "vitest";

import {
  SAMPLE_DOCX_BYTES,
  SAMPLE_XLSX_BYTES,
  documentImages,
  looseImages,
  sampleAttachments,
  sampleFiles,
  sampleImages,
} from "./files.ts";
import {
  sampleDocx,
  sampleLog,
  samplePdf,
  samplePng,
  sampleXlsx,
} from "./files-bytes.ts";

describe("sample files", () => {
  it("declares the packages' real sizes", async () => {
    await expect(sampleDocx()).resolves.toHaveLength(SAMPLE_DOCX_BYTES);
    await expect(sampleXlsx()).resolves.toHaveLength(SAMPLE_XLSX_BYTES);
  });

  it.each(
    sampleFiles.filter(({ contentType }) => contentType.startsWith("image/")),
  )("declares the size of $fileName", async ({ bytes, sizeBytes }) => {
    const content = await bytes();

    expect(content).toHaveLength(sizeBytes);
  });

  it("makes a PNG, a PDF and a log past the text limit", () => {
    expect([...samplePng().subarray(0, 4)]).toStrictEqual([137, 80, 78, 71]);

    const pdf = new TextDecoder().decode(samplePdf());

    expect(pdf.startsWith("%PDF-1.4")).toBe(true);
    expect(pdf.trimEnd().endsWith("%%EOF")).toBe(true);
    expect(sampleLog().length).toBeGreaterThan(512 * 1024);
  });

  it("points the PDF's cross-reference table at its objects", () => {
    const bytes = samplePdf();
    const text = new TextDecoder().decode(bytes);
    const start = Number(/startxref\n(\d+)/u.exec(text)?.[1]);

    expect(text.slice(start, start + 4)).toBe("xref");

    const offsets = [...text.matchAll(/^(\d{10}) 00000 n $/gmu)].map((match) =>
      Number(match[1]),
    );

    expect(offsets).toHaveLength(5);

    for (const [index, offset] of offsets.entries())
      expect(text.slice(offset).startsWith(`${index + 1} 0 obj`)).toBe(true);
  });

  it("lists an issue's design pictures apart from its project's others", () => {
    expect(documentImages["WEB-3"]?.map(({ fileName }) => fileName)).toContain(
      "change-plan-wide-r3.webp",
    );
    expect(looseImages("WEB")).toStrictEqual([]);
    expect(looseImages("PLAT").map(({ fileName }) => fileName)).toStrictEqual([
      "screenshot.png",
    ]);
  });

  it("lists a project's attachments and images with unique ids", () => {
    const ids = new Set(sampleFiles.map((file) => file.id));

    expect(ids.size).toBe(sampleFiles.length);
    expect(sampleAttachments()).toHaveLength(11);
    expect(sampleAttachments("MOB").map((file) => file.fileName)).toStrictEqual(
      ["store-listing.png"],
    );
    expect(sampleImages()).toStrictEqual([
      "![screenshot.png](/api/v1/issues/media/00000000-0000-4000-8000-00000000f112)",
    ]);
  });
});
