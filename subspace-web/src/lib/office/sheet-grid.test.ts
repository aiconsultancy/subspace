import { describe, expect, it } from "vitest";

import {
  MergeMap,
  buildRows,
  columnLabel,
  columnNumber,
  columnOfReference,
  columnWidths,
  parseRange,
} from "./sheet-grid.ts";

import type { CellValue } from "./sheet-grid.ts";

describe("columns", () => {
  it.each([
    [1, "A"],
    [26, "Z"],
    [27, "AA"],
    [50, "AX"],
    [702, "ZZ"],
    [703, "AAA"],
    [16_384, "XFD"],
  ])("labels column %d as %s", (column, label) => {
    expect([columnLabel(column), columnNumber(label)]).toStrictEqual([
      label,
      column,
    ]);
  });

  it.each([["XFE"], ["AAAA"], [""], ["A1"], ["É"]])(
    "refuses %j as a column",
    (letters) => {
      expect(columnNumber(letters)).toBeNull();
    },
  );

  it.each([
    ["B7", 2],
    ["$B$7", 2],
    ["ab12", 28],
    ["7", null],
    [null, null],
  ])("finds the column of %j as %j", (reference, column) => {
    expect(columnOfReference(reference)).toBe(column);
  });
});

describe("parseRange", () => {
  it.each([
    ["A1:C3", { top: 1, left: 1, bottom: 3, right: 3 }],
    ["$B$2:$D$5", { top: 2, left: 2, bottom: 5, right: 4 }],
    ["C3:A1", { top: 1, left: 1, bottom: 3, right: 3 }],
    ["B4", { top: 4, left: 2, bottom: 4, right: 2 }],
    [" A1:B2 ", { top: 1, left: 1, bottom: 2, right: 2 }],
  ])("reads %j", (reference, range) => {
    expect(parseRange(reference)).toStrictEqual(range);
  });

  it.each([
    ["A0:B2"],
    ["A1:B0"],
    ["A:B"],
    ["1:2"],
    ["XFE1:XFE2"],
    [""],
    ["A1:"],
  ])("refuses %j", (reference) => {
    expect(parseRange(reference)).toBeNull();
  });
});

describe("MergeMap", () => {
  it("marks the anchor with its spans and the rest as covered", () => {
    const merges = new MergeMap(10, 5);

    merges.add({ top: 2, left: 2, bottom: 3, right: 4 });

    expect([
      merges.anchorAt(2, 2),
      merges.covers(3, 4),
      merges.covers(2, 5),
      merges.lastRow,
      merges.lastColumn,
    ]).toStrictEqual([{ rowSpan: 2, colSpan: 3 }, true, false, 3, 4]);
  });

  it("keeps the first of two overlapping merges", () => {
    const merges = new MergeMap(10, 5);

    expect([
      merges.add({ top: 1, left: 1, bottom: 2, right: 2 }),
      merges.add({ top: 2, left: 2, bottom: 3, right: 3 }),
      merges.add({ top: 3, left: 1, bottom: 3, right: 2 }),
    ]).toStrictEqual([true, false, true]);
  });

  it("clips a merge to the visible area", () => {
    const merges = new MergeMap(10, 5);

    merges.add({ top: 9, left: 4, bottom: 2000, right: 16_384 });

    expect(merges.anchorAt(9, 4)).toStrictEqual({ rowSpan: 2, colSpan: 2 });
  });

  it.each([
    [
      "starts below the visible rows",
      { top: 11, left: 1, bottom: 12, right: 2 },
    ],
    [
      "starts right of the visible columns",
      { top: 1, left: 6, bottom: 2, right: 7 },
    ],
    ["is clipped to one cell", { top: 10, left: 5, bottom: 20, right: 9 }],
    ["is one cell", { top: 2, left: 2, bottom: 2, right: 2 }],
  ])("ignores a merge that %s", (_label, range) => {
    const merges = new MergeMap(10, 5);

    expect(merges.add(range)).toBe(false);
  });

  it("answers for cells outside the visible area", () => {
    expect(new MergeMap(10, 5).covers(11, 6)).toBe(false);
  });
});

describe("buildRows", () => {
  const value = (text: string): CellValue => ({
    text,
    bold: false,
    align: "left",
  });

  it("fills empty cells and leaves out covered ones", () => {
    const merges = new MergeMap(10, 5);

    merges.add({ top: 1, left: 1, bottom: 2, right: 2 });

    const rows = buildRows(
      new Map([
        ["1:1", value("Merged")],
        ["2:3", value("C2")],
      ]),
      merges,
      2,
      3,
    );

    expect(
      rows.map((row) =>
        row.cells.map((cell) => [
          cell.column,
          cell.text,
          cell.rowSpan,
          cell.colSpan,
        ]),
      ),
    ).toStrictEqual([
      [
        [1, "Merged", 2, 2],
        [3, "", 1, 1],
      ],
      [[3, "C2", 1, 1]],
    ]);
  });

  it("numbers every row from 1, empty ones included", () => {
    const rows = buildRows(
      new Map([["3:1", value("Third")]]),
      new MergeMap(10, 5),
      3,
      1,
    );

    expect(rows.map((row) => [row.number, row.cells.length])).toStrictEqual([
      [1, 1],
      [2, 1],
      [3, 1],
    ]);
  });
});

describe("columnWidths", () => {
  it("turns widths in characters into pixels within 24 to 400", () => {
    const widths = columnWidths(
      [
        { min: 1, max: 1, width: 10 },
        { min: 2, max: 3, width: 1 },
        { min: 4, max: 4, width: 255 },
      ],
      null,
      5,
    );

    expect(widths).toStrictEqual([
      { label: "A", width: 75 },
      { label: "B", width: 24 },
      { label: "C", width: 24 },
      { label: "D", width: 400 },
      { label: "E", width: 64 },
    ]);
  });

  it("uses the sheet's default width for undeclared columns", () => {
    expect(columnWidths([], 20, 2).map((column) => column.width)).toStrictEqual(
      [145, 145],
    );
  });

  it("ignores declarations past the shown columns", () => {
    expect(
      columnWidths([{ min: 3, max: 16_384, width: 30 }], null, 2),
    ).toHaveLength(2);
  });
});
