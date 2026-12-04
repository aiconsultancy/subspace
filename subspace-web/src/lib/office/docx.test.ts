import { describe, expect, it, vi } from "vitest";

import {
  DOCX_RENDER_OPTIONS,
  WORD_MAX_XML_BYTES,
  checkWordPackage,
  prepareWord,
} from "./docx.ts";
import { buildDocument } from "@/test/office-fixtures.ts";
import { openOfficeZip } from "./office-zip.ts";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("Expected a rejection.");
}

const PARAGRAPH = "<w:p><w:r><w:t>Hello</w:t></w:r></w:p>";

describe("prepareWord", () => {
  it("gives back the bytes of a document within the limits", async () => {
    const bytes = await buildDocument(PARAGRAPH);
    const document = await prepareWord(new Blob([bytes.slice()]));

    expect(Array.from(document.bytes)).toStrictEqual(Array.from(bytes));
  });

  it("reads a blob once", async () => {
    const blob = new Blob([(await buildDocument(PARAGRAPH)).slice()]);
    const read = vi.spyOn(blob, "arrayBuffer");

    await prepareWord(blob);

    expect(read).toHaveBeenCalledTimes(1);
  });

  it("refuses a blob over the size limit without reading it", async () => {
    const blob = new Blob([(await buildDocument(PARAGRAPH)).slice()]);
    const read = vi.spyOn(blob, "arrayBuffer");

    await expect(
      prepareWord(blob, { maxFileBytes: 100 }),
    ).rejects.toMatchObject({ reason: "too-big", limit: "size" });
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a file over the size limit", async () => {
    const error = await rejection(
      prepareWord(await buildDocument(PARAGRAPH), { maxFileBytes: 100 }),
    );

    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "too-big", limit: "size" }),
    );
  });

  it("refuses a file that is not a package", async () => {
    const error = await rejection(
      prepareWord(new TextEncoder().encode("{\\rtf1 not a docx}")),
    );

    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "unreadable" }),
    );
  });
});

describe("checkWordPackage", () => {
  it("refuses a package with more XML than the limit", async () => {
    const zip = await openOfficeZip(await buildDocument(PARAGRAPH.repeat(200)));
    const error = await rejection(checkWordPackage(zip, 2000));

    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "too-big", limit: "word-xml" }),
    );
  });

  it("counts XML across parts", async () => {
    const zip = await openOfficeZip(
      await buildDocument(PARAGRAPH, {
        "word/header1.xml": `<w:hdr>${"<w:p/>".repeat(300)}</w:hdr>`,
      }),
    );

    await expect(checkWordPackage(zip, 1500)).rejects.toStrictEqual(
      expect.objectContaining({ limit: "word-xml" }),
    );
  });

  it("counts XML by its content, not its name", async () => {
    const zip = await openOfficeZip(
      await buildDocument(PARAGRAPH, {
        "word/media/note.bin": `  ${"<x/>".repeat(500)}`,
      }),
    );

    await expect(checkWordPackage(zip, 1500)).rejects.toStrictEqual(
      expect.objectContaining({ limit: "word-xml" }),
    );
  });

  it("does not count binary parts such as images", async () => {
    const image = new Uint8Array(5000).fill(137);

    const zip = await openOfficeZip(
      await buildDocument(PARAGRAPH, { "word/media/image1.bin": image }),
    );

    await expect(checkWordPackage(zip, 1500)).resolves.toBeUndefined();
  });

  it("allows 15 MB of XML by default", () => {
    expect(WORD_MAX_XML_BYTES).toBe(15_000_000);
  });
});

describe("DOCX_RENDER_OPTIONS", () => {
  it("turns off fonts, alternative chunks, comments, changes and experiments", () => {
    expect(DOCX_RENDER_OPTIONS).toStrictEqual({
      inWrapper: true,
      breakPages: true,
      ignoreFonts: true,
      useBase64URL: true,
      renderAltChunks: false,
      renderComments: false,
      renderChanges: false,
      experimental: false,
    });
  });
});
