import { describe, expect, it } from "vitest";

import { OfficePreviewError } from "./errors.ts";
import { buildZip, withDeclaredSize } from "@/test/office-fixtures.ts";
import {
  DEFAULT_ZIP_LIMITS,
  isUnsafeEntryName,
  readZipDirectory,
} from "./zip-directory.ts";

import type { ZipLimits } from "./zip-directory.ts";

interface EntrySpec {
  readonly name: string;
  readonly compressed?: number;
  readonly uncompressed?: number;
  readonly flags?: number;
  readonly method?: number;
  /** Write both sizes as the 32-bit maximum and the real ones in a ZIP64 extra field. */
  readonly zip64Sizes?: boolean;
}

const MAX_UINT32 = 4_294_967_295;
const UTF8_FLAG = 2048;

/**
 * A package that is only a central directory and its end record, which is
 * all `readZipDirectory` reads. With `zip64`, the end record points to a
 * ZIP64 end record for the count and offset.
 */
function directoryOnly(
  entries: readonly EntrySpec[],
  zip64 = false,
): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];

  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    const extra = entry.zip64Sizes === true ? 20 : 0;
    const header = new Uint8Array(46 + name.length + extra);
    const view = new DataView(header.buffer);

    view.setUint32(0, 33_639_248, true);
    view.setUint16(8, entry.flags ?? UTF8_FLAG, true);
    view.setUint16(10, entry.method ?? 8, true);

    if (entry.zip64Sizes === true) {
      view.setUint32(20, MAX_UINT32, true);
      view.setUint32(24, MAX_UINT32, true);
      view.setUint16(30, extra, true);
      view.setUint16(46 + name.length, 1, true);
      view.setUint16(48 + name.length, 16, true);
      view.setBigUint64(
        50 + name.length,
        BigInt(entry.uncompressed ?? 0),
        true,
      );
      view.setBigUint64(58 + name.length, BigInt(entry.compressed ?? 0), true);
    } else {
      view.setUint32(20, entry.compressed ?? 10, true);
      view.setUint32(24, entry.uncompressed ?? 10, true);
    }

    view.setUint16(28, name.length, true);
    header.set(name, 46);
    parts.push(header);
  }

  const directoryBytes = parts.reduce((total, part) => total + part.length, 0);

  if (zip64) {
    const record = new Uint8Array(56);
    const recordView = new DataView(record.buffer);

    recordView.setUint32(0, 101_075_792, true);
    recordView.setBigUint64(32, BigInt(entries.length), true);
    recordView.setBigUint64(48, 0n, true);

    const locator = new Uint8Array(20);
    const locatorView = new DataView(locator.buffer);

    locatorView.setUint32(0, 117_853_008, true);
    locatorView.setBigUint64(8, BigInt(directoryBytes), true);
    parts.push(record, locator);
  }

  const end = new Uint8Array(22);
  const endView = new DataView(end.buffer);

  endView.setUint32(0, 101_010_256, true);
  endView.setUint16(10, zip64 ? 65_535 : entries.length, true);
  endView.setUint32(16, zip64 ? MAX_UINT32 : 0, true);
  parts.push(end);

  const bytes = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );

  let at = 0;

  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }

  return bytes;
}

function failure(read: () => unknown): {
  reason: string;
  limit: string | null;
} {
  try {
    read();
  } catch (error) {
    if (!(error instanceof OfficePreviewError)) throw error;

    return { reason: error.reason, limit: error.limit };
  }

  throw new Error("Expected the read to fail.");
}

const SMALL_LIMITS: ZipLimits = {
  maxEntries: 3,
  maxExpandedBytes: 1000,
  maxCompressionRatio: 10,
  ratioFloorBytes: 100,
};

describe("readZipDirectory", () => {
  it("reads a package JSZip wrote", async () => {
    const bytes = await buildZip({
      "a.xml": "<a/>",
      "folder/b.txt": "Hello, world",
    });

    expect(readZipDirectory(bytes).map((entry) => entry.name)).toStrictEqual([
      "a.xml",
      "folder/",
      "folder/b.txt",
    ]);
  });

  it("gives declared sizes and marks folders", () => {
    const entries = readZipDirectory(
      directoryOnly([
        { name: "docs/" },
        { name: "docs/a.xml", compressed: 7, uncompressed: 30 },
      ]),
    );

    expect(entries).toStrictEqual([
      {
        name: "docs/",
        directory: true,
        compressedSize: 10,
        uncompressedSize: 10,
      },
      {
        name: "docs/a.xml",
        directory: false,
        compressedSize: 7,
        uncompressedSize: 30,
      },
    ]);
  });

  it("reads names that are not flagged as UTF-8 as Latin-1", () => {
    const [entry] = readZipDirectory(
      directoryOnly([{ name: "caf\u00E9.xml", flags: 0 }]),
    );

    expect(entry?.name).toBe("caf\u00C3\u00A9.xml");
  });

  it("reads a ZIP64 end record and ZIP64 sizes", () => {
    const entries = readZipDirectory(
      directoryOnly(
        [
          {
            name: "a.xml",
            compressed: 50,
            uncompressed: 400,
            zip64Sizes: true,
          },
        ],
        true,
      ),
    );

    expect(entries).toStrictEqual([
      {
        name: "a.xml",
        directory: false,
        compressedSize: 50,
        uncompressedSize: 400,
      },
    ]);
  });

  it("refuses more entries than the limit", () => {
    const entries = ["a", "b", "c", "d"].map((name) => ({ name }));

    expect(
      failure(() => readZipDirectory(directoryOnly(entries), SMALL_LIMITS)),
    ).toStrictEqual({
      reason: "too-big",
      limit: "entries",
    });
  });

  it("refuses more declared bytes than the budget", () => {
    const entries = [
      { name: "a", compressed: 400, uncompressed: 600 },
      { name: "b", compressed: 400, uncompressed: 600 },
    ];

    expect(
      failure(() => readZipDirectory(directoryOnly(entries), SMALL_LIMITS)),
    ).toStrictEqual({
      reason: "too-big",
      limit: "expanded",
    });
  });

  it("refuses an entry that inflates far more than Office XML does", () => {
    const bomb = [{ name: "a", compressed: 10, uncompressed: 500 }];

    expect(
      failure(() => readZipDirectory(directoryOnly(bomb), SMALL_LIMITS)),
    ).toStrictEqual({
      reason: "too-big",
      limit: "compression-ratio",
    });
  });

  it.each([
    [
      "a small entry under the ratio floor",
      { name: "a", compressed: 1, uncompressed: 99 },
    ],
    [
      "a large entry at the ratio",
      { name: "a", compressed: 50, uncompressed: 500 },
    ],
  ])("accepts %s", (_label, entry) => {
    expect(readZipDirectory(directoryOnly([entry]), SMALL_LIMITS)).toHaveLength(
      1,
    );
  });

  it("counts a ZIP64 size against the budget", () => {
    const huge = [
      {
        name: "a",
        compressed: 900_000_000,
        uncompressed: 5_000_000_000,
        zip64Sizes: true,
      },
    ];

    expect(
      failure(() => readZipDirectory(directoryOnly(huge, true))),
    ).toStrictEqual({
      reason: "too-big",
      limit: "expanded",
    });
  });

  it.each([
    ["an encrypted entry", { name: "a", flags: 1 }],
    ["an unsupported compression method", { name: "a", method: 12 }],
    ["a name that climbs out", { name: "../a.xml" }],
    ["an absolute name", { name: "/a.xml" }],
  ])("refuses %s as unreadable", (_label, entry) => {
    expect(
      failure(() => readZipDirectory(directoryOnly([entry]))),
    ).toStrictEqual({
      reason: "unreadable",
      limit: null,
    });
  });

  it("refuses a repeated name", () => {
    const repeated = directoryOnly([{ name: "a.xml" }, { name: "a.xml" }]);

    expect(failure(() => readZipDirectory(repeated))).toStrictEqual({
      reason: "unreadable",
      limit: null,
    });
  });

  it.each([
    [
      "bytes that are not a zip",
      new TextEncoder().encode("plain text, not a package"),
    ],
    ["an empty file", new Uint8Array(0)],
    ["a directory cut short", directoryOnly([{ name: "a.xml" }]).slice(10)],
  ])("refuses %s", (_label, bytes) => {
    expect(failure(() => readZipDirectory(bytes)).reason).toBe("unreadable");
  });

  it("refuses an end record that claims ZIP64 without the record", () => {
    const bytes = directoryOnly([{ name: "a" }]);

    new DataView(bytes.buffer).setUint16(bytes.length - 12, 65_535, true);

    expect(failure(() => readZipDirectory(bytes)).reason).toBe("unreadable");
  });

  it("reads the sizes a package declares, even false ones", async () => {
    const honest = await buildZip({ "a.xml": "<a/>".repeat(100) });
    const [entry] = readZipDirectory(withDeclaredSize(honest, "a.xml", 12));

    expect(entry?.uncompressedSize).toBe(12);
  });

  it("uses limits that match the API's upload checks by default", () => {
    expect(DEFAULT_ZIP_LIMITS).toStrictEqual({
      maxEntries: 1024,
      maxExpandedBytes: 100_000_000,
      maxCompressionRatio: 250,
      ratioFloorBytes: 1_048_576,
    });
  });
});

describe("isUnsafeEntryName", () => {
  it.each([
    ["", true],
    ["/etc/a", true],
    ["../a", true],
    ["word/../../a", true],
    ["word/..", true],
    ["word\\document.xml", true],
    ["C:/a", true],
    ["a\u0000b", true],
    ["word/document.xml", false],
    ["word/..media/a.xml", false],
    ["[Content_Types].xml", false],
  ])("calls %j unsafe: %s", (name, unsafe) => {
    expect(isUnsafeEntryName(name)).toBe(unsafe);
  });
});
