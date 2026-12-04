import { describe, expect, it } from "vitest";

import { buildZip, sheetXml } from "@/test/office-fixtures.ts";
import { openOfficeZip } from "./office-zip.ts";
import { parseXml } from "./ooxml.ts";
import { readSheetText } from "./sheet-stream.ts";

import type { SheetText } from "./sheet-stream.ts";

const PATH = "xl/worksheets/sheet1.xml";

function rows(count: number, prefix = ""): string {
  return Array.from(
    { length: count },
    (_item, index) =>
      `<${prefix}row r="${index + 1}" spans="1:3"><${prefix}c r="A${index + 1}"><${prefix}v>${index + 1}</${prefix}v></${prefix}c></${prefix}row>`,
  ).join("");
}

function merges(count: number, prefix = ""): string {
  const items = Array.from(
    { length: count },
    (_item, index) => `<${prefix}mergeCell ref="B${index + 1}:C${index + 1}"/>`,
  ).join("");

  return `<${prefix}mergeCells count="${count}">${items}</${prefix}mergeCells>`;
}

async function read(
  xml: string,
  limits = { maxRows: 1000, maxMerges: 100 },
): Promise<SheetText & { expanded: number }> {
  const zip = await openOfficeZip(await buildZip({ [PATH]: xml }));
  const text = await readSheetText(zip, PATH, limits);

  return { ...text, expanded: zip.expandedBytes };
}

describe("readSheetText", () => {
  it("keeps a sheet within the limit whole", async () => {
    const xml = sheetXml(rows(5), merges(2));
    const text = await read(xml);

    expect([text.xml, text.moreRows, text.mergeRefs]).toStrictEqual([
      xml,
      false,
      ["B1:C1", "B2:C2"],
    ]);
  });

  it("cuts a long sheet at the row limit, across chunk boundaries, and still parses", async () => {
    const text = await read(sheetXml(rows(20_000), merges(3)), {
      maxRows: 1000,
      maxMerges: 100,
    });

    const document = parseXml(text.xml);

    expect([
      document.getElementsByTagNameNS("*", "row").length,
      text.moreRows,
      text.mergeRefs.length,
    ]).toStrictEqual([1000, true, 3]);
  });

  it("closes a cut sheet with the namespace prefixes the sheet uses", async () => {
    const xml = `<x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><x:sheetData>${rows(30, "x:")}</x:sheetData>${merges(1, "x:")}</x:worksheet>`;
    const text = await read(xml, { maxRows: 10, maxMerges: 100 });

    expect([
      text.xml.endsWith("</x:sheetData></x:worksheet>"),
      parseXml(text.xml).getElementsByTagNameNS("*", "row").length,
      text.mergeRefs,
    ]).toStrictEqual([true, 10, ["B1:C1"]]);
  });

  it("keeps only the most merges a preview reads", async () => {
    const text = await read(sheetXml(rows(3), merges(50)), {
      maxRows: 1000,
      maxMerges: 5,
    });

    expect(text.mergeRefs).toStrictEqual([
      "B1:C1",
      "B2:C2",
      "B3:C3",
      "B4:C4",
      "B5:C5",
    ]);
  });

  it("stops inflating once a cut sheet's merges are read", async () => {
    const tail = "<extLst>".padEnd(400_000, " ").concat("</extLst>");
    const xml = sheetXml(rows(2000), merges(2) + tail);
    const text = await read(xml, { maxRows: 10, maxMerges: 100 });

    expect([text.mergeRefs.length, text.expanded < xml.length]).toStrictEqual([
      2,
      true,
    ]);
  });

  it("counts rows without numbers one after another", async () => {
    const plain = Array.from(
      { length: 12 },
      () => "<row><c><v>1</v></c></row>",
    ).join("");

    const text = await read(sheetXml(plain), { maxRows: 10, maxMerges: 100 });

    expect([
      text.moreRows,
      parseXml(text.xml).getElementsByTagNameNS("*", "row").length,
    ]).toStrictEqual([true, 10]);
  });
});
