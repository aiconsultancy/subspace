import { describe, expect, it } from "vitest";

import { OfficePreviewError, PreviewLoadError } from "./errors.ts";
import { buildZip, withDeclaredSize } from "@/test/office-fixtures.ts";
import { STOP_READING, openOfficeZip } from "./office-zip.ts";
import { DEFAULT_ZIP_LIMITS } from "./zip-directory.ts";

import type { ZipLimits } from "./zip-directory.ts";

const TIGHT_BUDGET: ZipLimits = {
  ...DEFAULT_ZIP_LIMITS,
  maxExpandedBytes: 1000,
  ratioFloorBytes: Number.MAX_SAFE_INTEGER,
};

/** A string that compresses poorly, so the deflated entry is several chunks. */
function noise(length: number): string {
  let state = 7;

  return Array.from({ length }, () => {
    state = (state * 48_271) % 2_147_483_647;

    return String.fromCodePoint(97 + (state % 26));
  }).join("");
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("Expected a rejection.");
}

describe("openOfficeZip", () => {
  it("reads an entry's text", async () => {
    const zip = await openOfficeZip(
      await buildZip({ "word/document.xml": "<w>Café</w>" }),
    );

    await expect(zip.text("word/document.xml")).resolves.toBe("<w>Café</w>");
  });

  it.each([
    ["a Blob", async (bytes: Uint8Array) => new Blob([bytes.slice()])],
    ["an ArrayBuffer", async (bytes: Uint8Array) => bytes.slice().buffer],
  ])("opens %s", async (_label, wrap) => {
    const zip = await openOfficeZip(
      await wrap(await buildZip({ "a.xml": "<a/>" })),
    );

    expect(zip.paths).toStrictEqual(["a.xml"]);
  });

  it("finds a part whatever its case, preferring an exact match", async () => {
    const zip = await openOfficeZip(
      await buildZip({
        "xl/SharedStrings.xml": "<one/>",
        "xl/sharedstrings.xml": "<two/>",
      }),
    );

    expect([
      zip.resolve("XL/SHAREDSTRINGS.XML"),
      zip.resolve("xl/sharedstrings.xml"),
      zip.has("xl/styles.xml"),
    ]).toStrictEqual(["xl/SharedStrings.xml", "xl/sharedstrings.xml", false]);
  });

  it("leaves folders out of the paths but keeps them in the records", async () => {
    const zip = await openOfficeZip(
      await buildZip({ "word/document.xml": "<w/>" }),
    );

    expect([zip.paths, zip.records.map((record) => record.name)]).toStrictEqual(
      [["word/document.xml"], ["word/", "word/document.xml"]],
    );
  });

  it("refuses a file over the size limit before reading it", async () => {
    const error = await rejection(
      openOfficeZip(await buildZip({ "a.xml": "<a/>" }), { maxFileBytes: 10 }),
    );

    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "too-big", limit: "size" }),
    );
  });

  it("refuses a package whose directory breaks the limits before loading JSZip", async () => {
    let loads = 0;

    const error = await rejection(
      openOfficeZip(await buildZip({ "a.xml": "<a/>", "b.xml": "<b/>" }), {
        limits: { ...DEFAULT_ZIP_LIMITS, maxEntries: 1 },
        loadJsZip: async () => {
          loads += 1;

          throw new Error("Not expected.");
        },
      }),
    );

    expect([error, loads]).toStrictEqual([
      expect.objectContaining({ reason: "too-big", limit: "entries" }),
      0,
    ]);
  });

  it("reports a previewer that did not load as a load error", async () => {
    const offline = new TypeError(
      "Failed to fetch dynamically imported module",
    );

    const error = await rejection(
      openOfficeZip(await buildZip({ "a.xml": "<a/>" }), {
        loadJsZip: async () => {
          throw offline;
        },
      }),
    );

    expect(error).toBeInstanceOf(PreviewLoadError);
    expect((error as PreviewLoadError).cause).toBe(offline);
  });

  it("refuses a package JSZip cannot open as unreadable", async () => {
    const bytes = await buildZip({ "a.xml": "<a/>" });

    bytes.fill(0, 0, 30);

    const error = await rejection(openOfficeZip(bytes));

    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "unreadable" }),
    );
  });

  it("refuses a missing part as unreadable", async () => {
    const zip = await openOfficeZip(await buildZip({ "a.xml": "<a/>" }));
    const error = await rejection(zip.text("b.xml"));

    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "unreadable" }),
    );
  });

  it("stops at the budget when a package lies about its sizes", async () => {
    const honest = await buildZip({ "a.xml": noise(50_000) });

    const zip = await openOfficeZip(withDeclaredSize(honest, "a.xml", 10), {
      limits: TIGHT_BUDGET,
    });

    const error = await rejection(zip.text("a.xml"));

    expect(error).toBeInstanceOf(OfficePreviewError);
    expect(error).toStrictEqual(
      expect.objectContaining({ reason: "too-big", limit: "expanded" }),
    );
  });

  it("shares one budget across reads", async () => {
    const zip = await openOfficeZip(
      await buildZip({
        "a.xml": "<a>".padEnd(600, "a"),
        "b.xml": "<b>".padEnd(600, "b"),
      }),
      { limits: { ...TIGHT_BUDGET, maxExpandedBytes: 1500 } },
    );

    await zip.text("a.xml");
    await zip.text("a.xml");

    const error = await rejection(zip.text("b.xml"));

    expect([zip.expandedBytes > 1500, error]).toStrictEqual([
      true,
      expect.objectContaining({ limit: "expanded" }),
    ]);
  });

  it("stops inflating when the handler says so", async () => {
    const zip = await openOfficeZip(
      await buildZip({ "a.xml": noise(400_000) }),
    );

    let chunks = 0;

    await zip.read("a.xml", () => {
      chunks += 1;

      return STOP_READING;
    });

    expect([chunks, zip.expandedBytes < 400_000]).toStrictEqual([1, true]);
  });

  it("ends the read with the handler's error", async () => {
    const zip = await openOfficeZip(await buildZip({ "a.xml": noise(1000) }));
    const problem = new Error("Handler failed.");

    const error = await rejection(
      zip.read("a.xml", () => {
        throw problem;
      }),
    );

    expect(error).toBe(problem);
  });
});
