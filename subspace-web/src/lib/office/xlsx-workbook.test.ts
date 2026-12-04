import { describe, expect, it } from "vitest";

import {
  buildWorkbook,
  buildZip,
  relationshipsXml,
  sheetXml,
  workbookFiles,
} from "@/test/office-fixtures.ts";
import { SHEET_MAX_COLUMNS, SHEET_MAX_ROWS } from "./xlsx-sheet.ts";
import {
  SHEET_LIMIT_NOTE,
  readWorkbook,
  skippedSheetsNote,
} from "./xlsx-workbook.ts";

import type { SheetModel } from "./sheet-grid.ts";
import type { SheetSpec, WorkbookSpec } from "@/test/office-fixtures.ts";

/**
 * Styles: 0 plain; 1 bold; 2 date `dd/mm/yyyy` (built-in 14); 3 custom
 * `0.0%`; 4 centred; 5 currency; 6 bold through a font that says `val="0"`.
 */
const STYLES = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="0.0%"/>
    <numFmt numFmtId="165" formatCode="[$£-809]#,##0.00"/>
  </numFmts>
  <fonts count="3"><font/><font><b/></font><font><b val="0"/></font></fonts>
  <cellXfs count="7">
    <xf numFmtId="0" fontId="0"/>
    <xf numFmtId="0" fontId="1"/>
    <xf numFmtId="14" fontId="0"/>
    <xf numFmtId="164" fontId="0"/>
    <xf numFmtId="0" fontId="0"><alignment horizontal="centerContinuous"/></xf>
    <xf numFmtId="165" fontId="0"><alignment horizontal="left"/></xf>
    <xf numFmtId="0" fontId="2"/>
  </cellXfs>
</styleSheet>`;

async function firstSheet(spec: WorkbookSpec): Promise<SheetModel> {
  const workbook = await readWorkbook(await buildWorkbook(spec));

  return workbook.sheet(0);
}

async function oneSheet(
  rows: string,
  after = "",
  before = "",
): Promise<SheetModel> {
  return firstSheet({
    sheets: [{ name: "Data", xml: sheetXml(rows, after, before) }],
    strings: ["<t>Shared</t>", "<r><t>Rich </t></r><r><t>text</t></r>"],
    styles: STYLES,
  });
}

function texts(sheet: SheetModel): string[][] {
  return sheet.rows.map((row) => row.cells.map((cell) => cell.text));
}

function cellAt(sheet: SheetModel, row: number, column: number) {
  return sheet.rows[row - 1]?.cells.find((cell) => cell.column === column);
}

describe("readWorkbook", () => {
  it("lists visible worksheets and counts the rest", async () => {
    const sheets: SheetSpec[] = [
      { name: "Summary", xml: sheetXml("") },
      { name: "Hidden", xml: sheetXml(""), state: "hidden" },
      { name: "Very hidden", xml: sheetXml(""), state: "veryHidden" },
      { name: "Chart", xml: sheetXml(""), type: "chartsheet" },
      { name: "Missing part" },
      { name: "Plans", xml: sheetXml("") },
    ];

    const workbook = await readWorkbook(await buildWorkbook({ sheets }));

    expect([workbook.sheets, workbook.skipped]).toStrictEqual([
      [{ name: "Summary" }, { name: "Plans" }],
      4,
    ]);
  });

  it("reads each sheet once", async () => {
    const workbook = await readWorkbook(
      await buildWorkbook({
        sheets: [
          {
            name: "Data",
            xml: sheetXml('<row r="1"><c r="A1"><v>1</v></c></row>'),
          },
        ],
      }),
    );

    const [first, second] = await Promise.all([
      workbook.sheet(0),
      workbook.sheet(0),
    ]);

    expect(first).toBe(second);
  });

  it("refuses a sheet it does not have", async () => {
    const workbook = await readWorkbook(
      await buildWorkbook({ sheets: [{ name: "Data", xml: sheetXml("") }] }),
    );

    await expect(workbook.sheet(3)).rejects.toThrow(RangeError);
  });

  it("finds the workbook through the package relationships", async () => {
    const files = workbookFiles({
      sheets: [
        {
          name: "Moved",
          xml: sheetXml('<row r="1"><c r="A1"><v>5</v></c></row>'),
        },
      ],
    });

    const moved: Record<string, string> = {};

    for (const [path, content] of Object.entries(files)) {
      moved[path.replace(/^xl\//u, "book/")] = content;
    }

    moved["_rels/.rels"] = relationshipsXml([
      { id: "rId1", type: "officeDocument", target: "book/workbook.xml" },
    ]);

    const workbook = await readWorkbook(await buildZip(moved));

    expect(texts(await workbook.sheet(0))).toStrictEqual([["5"]]);
  });

  it("refuses a workbook part that is not XML", async () => {
    const files = workbookFiles({
      sheets: [{ name: "Data", xml: sheetXml("") }],
    });

    files["xl/workbook.xml"] = "not xml";

    await expect(readWorkbook(await buildZip(files))).rejects.toStrictEqual(
      expect.objectContaining({ reason: "unreadable" }),
    );
  });
});

describe("cell values", () => {
  it.each([
    ["a shared string", '<c r="A1" t="s"><v>0</v></c>', "Shared", "left"],
    [
      "a rich shared string",
      '<c r="A1" t="s"><v>1</v></c>',
      "Rich text",
      "left",
    ],
    [
      "an inline string",
      '<c r="A1" t="inlineStr"><is><t>Inline</t></is></c>',
      "Inline",
      "left",
    ],
    [
      "a formula's text",
      '<c r="A1" t="str"><f>A2&amp;"!"</f><v>Done!</v></c>',
      "Done!",
      "left",
    ],
    ["true", '<c r="A1" t="b"><v>1</v></c>', "TRUE", "center"],
    ["false", '<c r="A1" t="b"><v>0</v></c>', "FALSE", "center"],
    ["an error", '<c r="A1" t="e"><v>#DIV/0!</v></c>', "#DIV/0!", "center"],
    ["a number", '<c r="A1"><v>1234.5</v></c>', "1234.5", "right"],
    ["a formula's number", '<c r="A1"><f>1+1</f><v>2</v></c>', "2", "right"],
    [
      "a number Excel stored as text",
      '<c r="A1"><v>n/a</v></c>',
      "n/a",
      "left",
    ],
    [
      "a date by style",
      '<c r="A1" s="2"><v>45658</v></c>',
      "01/01/2025",
      "right",
    ],
    ["a percentage", '<c r="A1" s="3"><v>0.256</v></c>', "25.6%", "right"],
    [
      "an ISO date cell",
      '<c r="A1" t="d" s="2"><v>2025-01-01T00:00:00</v></c>',
      "01/01/2025",
      "right",
    ],
    [
      "an ISO date cell without a date style",
      '<c r="A1" t="d"><v>2025-01-01</v></c>',
      "2025-01-01",
      "right",
    ],
  ])("shows %s", async (_label, cell, text, align) => {
    const sheet = await oneSheet(`<row r="1">${cell}</row>`);

    expect(cellAt(sheet, 1, 1)).toStrictEqual(
      expect.objectContaining({ text, align }),
    );
  });

  it.each([
    ["bold", '<c r="A1" s="1"><v>1</v></c>', { bold: true, align: "right" }],
    [
      "a style's alignment over the value's",
      '<c r="A1" s="4"><v>1</v></c>',
      { bold: false, align: "center" },
    ],
    [
      "a left-aligned currency",
      '<c r="A1" s="5"><v>1234.5</v></c>',
      { text: "£1,234.50", align: "left" },
    ],
    [
      "a font whose bold is off",
      '<c r="A1" s="6"><v>1</v></c>',
      { bold: false },
    ],
    [
      "a style the workbook does not have",
      '<c r="A1" s="40"><v>1</v></c>',
      { text: "1", bold: false },
    ],
  ])("applies %s", async (_label, cell, expected) => {
    const sheet = await oneSheet(`<row r="1">${cell}</row>`);

    expect(cellAt(sheet, 1, 1)).toStrictEqual(
      expect.objectContaining(expected),
    );
  });

  it("reads dates in the 1904 system", async () => {
    const sheet = await firstSheet({
      sheets: [
        {
          name: "Data",
          xml: sheetXml(
            '<row r="1"><c r="A1" s="2"><v>0</v></c><c r="B1" s="2" t="d"><v>1904-01-02</v></c></row>',
          ),
        },
      ],
      styles: STYLES,
      date1904: true,
    });

    expect(texts(sheet)).toStrictEqual([["01/01/1904", "02/01/1904"]]);
  });

  it("shows nothing for a shared string the workbook does not have", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1" t="s"><v>9</v></c></row>',
    );

    expect(sheet.rows).toStrictEqual([]);
  });

  it("leaves empty and value-less cells blank", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1" s="1"/><c r="B1" t="s"/><c r="C1"><v>3</v></c></row>',
    );

    expect(texts(sheet)).toStrictEqual([["", "", "3"]]);
  });

  it("places cells without references one after another", async () => {
    const sheet = await oneSheet(
      '<row><c><v>1</v></c><c r="C1"><v>3</v></c><c><v>4</v></c></row><row><c><v>5</v></c></row>',
    );

    expect(texts(sheet)).toStrictEqual([
      ["1", "", "3", "4"],
      ["5", "", "", ""],
    ]);
  });

  it("decodes escaped characters in strings", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>One_x000A_Two</t></is></c></row>',
    );

    expect(texts(sheet)).toStrictEqual([["One\nTwo"]]);
  });
});

describe("sheet layout", () => {
  it("shows every row up to the last with a value", async () => {
    const sheet = await oneSheet('<row r="3"><c r="B3"><v>1</v></c></row>');

    expect(texts(sheet)).toStrictEqual([
      ["", ""],
      ["", ""],
      ["", "1"],
    ]);
  });

  it("merges cells, keeping the first of overlapping merges", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row><row r="2"><c r="A2"><v>4</v></c></row>',
      '<mergeCells count="3"><mergeCell ref="A1:B2"/><mergeCell ref="B2:C3"/><mergeCell ref="bad"/></mergeCells>',
    );

    expect(
      sheet.rows.map((row) =>
        row.cells.map((cell) => [cell.text, cell.rowSpan, cell.colSpan]),
      ),
    ).toStrictEqual([
      [
        ["1", 2, 2],
        ["3", 1, 1],
      ],
      [["", 1, 1]],
    ]);
  });

  it("extends the grid to a merge past the values", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1"><v>1</v></c></row>',
      '<mergeCells><mergeCell ref="A1:D4"/></mergeCells>',
    );

    expect([sheet.rows.length, sheet.columns.length]).toStrictEqual([4, 4]);
  });

  it("reads column widths and the default width", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="C1"><v>1</v></c></row>',
      "",
      '<sheetFormatPr defaultColWidth="12"/><cols><col min="1" max="1" width="20"/><col min="2" max="2" width="0"/></cols>',
    );

    expect(sheet.columns).toStrictEqual([
      { label: "A", width: 145 },
      { label: "B", width: 89 },
      { label: "C", width: 89 },
    ]);
  });
});

describe("sheet limits", () => {
  it(`shows the first ${SHEET_MAX_ROWS} rows and says there are more`, async () => {
    const rows = Array.from(
      { length: SHEET_MAX_ROWS + 200 },
      (_item, index) =>
        `<row r="${index + 1}"><c r="A${index + 1}"><v>${index + 1}</v></c></row>`,
    ).join("");

    const sheet = await oneSheet(
      rows,
      '<mergeCells><mergeCell ref="B1:C2"/></mergeCells>',
    );

    expect([
      sheet.rows.length,
      sheet.rows.at(-1)?.cells[0]?.text,
      sheet.moreRows,
      cellAt(sheet, 1, 2)?.colSpan,
    ]).toStrictEqual([SHEET_MAX_ROWS, String(SHEET_MAX_ROWS), true, 2]);
  });

  it("shows columns A to AX and says there are more", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1"><v>1</v></c><c r="AX1"><v>50</v></c><c r="AY1"><v>51</v></c></row>',
    );

    expect([
      sheet.columns.length,
      sheet.columns.at(-1)?.label,
      sheet.moreColumns,
      sheet.moreRows,
    ]).toStrictEqual([SHEET_MAX_COLUMNS, "AX", true, false]);
  });

  it("does not count an empty cell past the limit as more columns", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="A1"><v>1</v></c><c r="AY1" s="1"/></row>',
    );

    expect(sheet.moreColumns).toBe(false);
  });

  it("clips a merge that runs past the limits", async () => {
    const sheet = await oneSheet(
      '<row r="1"><c r="AW1"><v>1</v></c></row>',
      '<mergeCells><mergeCell ref="AW1:BZ2"/></mergeCells>',
    );

    expect(cellAt(sheet, 1, 49)).toStrictEqual(
      expect.objectContaining({ rowSpan: 2, colSpan: 2 }),
    );
  });
});

describe("notes", () => {
  it("describes the sheet limits", () => {
    expect(SHEET_LIMIT_NOTE).toBe(
      "This shows the first 1,000 rows and columns A to AX of each sheet. Download the file to see all of it.",
    );
  });

  it.each([
    [0, null],
    [1, "1 hidden or chart sheet isn’t shown. Download the file to see it."],
    [
      3,
      "3 hidden or chart sheets aren’t shown. Download the file to see them.",
    ],
  ])("describes %d skipped sheets", (skipped, note) => {
    expect(skippedSheetsNote(skipped)).toBe(note);
  });
});
