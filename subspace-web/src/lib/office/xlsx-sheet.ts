import { formatExcelNumber, isDateFormat } from "./number-format.ts";
import {
  elementsByName,
  firstChild,
  parseXml,
  stringItemText,
} from "./ooxml.ts";
import { isoToSerial } from "./serial-date.ts";
import {
  MergeMap,
  buildRows,
  columnOfReference,
  columnWidths,
  parseRange,
} from "./sheet-grid.ts";
import { readSheetText } from "./sheet-stream.ts";
import { PLAIN_STYLE } from "./xlsx-styles.ts";

import type { OfficeZip } from "./office-zip.ts";
import type { CellValue, SheetModel } from "./sheet-grid.ts";
import type { CellAlign, CellStyle } from "./xlsx-styles.ts";

/**
 * Reads one worksheet into the grid the viewer shows: the text Excel shows
 * in each cell, bold, alignment, merged cells and approximate column
 * widths, for the first 1,000 rows and 50 columns (A to AX). Formulas show
 * their last calculated value.
 */

/** Rows a sheet shows; the rest are skipped while reading. */
export const SHEET_MAX_ROWS = 1000;

/** Columns a sheet shows, A to AX. */
export const SHEET_MAX_COLUMNS = 50;

/** Merge declarations a sheet reads, including invalid and overlapping ones. */
export const SHEET_MAX_MERGES = 10_000;

/** What every sheet of a workbook shares. */
export interface WorkbookContext {
  readonly sharedStrings: readonly string[];
  readonly styles: readonly CellStyle[];
  readonly date1904: boolean;
}

function shown(
  text: string,
  style: CellStyle,
  align: CellAlign,
): CellValue | null {
  return text === ""
    ? null
    : { text, bold: style.bold, align: style.align ?? align };
}

function dateCell(
  raw: string,
  style: CellStyle,
  context: WorkbookContext,
): CellValue | null {
  const serial = isoToSerial(raw, context.date1904);

  if (serial === null || !isDateFormat(style.format))
    return shown(raw, style, "right");

  return shown(
    formatExcelNumber(serial, style.format, context.date1904),
    style,
    "right",
  );
}

function numberCell(
  raw: string,
  style: CellStyle,
  context: WorkbookContext,
): CellValue | null {
  if (raw.trim() === "") return null;

  const value = Number(raw);

  if (!Number.isFinite(value)) return shown(raw, style, "left");

  return shown(
    formatExcelNumber(value, style.format, context.date1904),
    style,
    "right",
  );
}

/** A cell's shown value, or `null` when it shows nothing. */
export function cellValue(
  cell: Element,
  context: WorkbookContext,
): CellValue | null {
  const style =
    context.styles[Number(cell.getAttribute("s") ?? "0")] ?? PLAIN_STYLE;

  const raw = firstChild(cell, "v")?.textContent ?? null;

  switch (cell.getAttribute("t")) {
    case "s": {
      if (raw === null) return null;

      return shown(context.sharedStrings[Number(raw)] ?? "", style, "left");
    }

    case "inlineStr": {
      const inline = firstChild(cell, "is");

      return shown(
        inline === null ? "" : stringItemText(inline),
        style,
        "left",
      );
    }

    case "str": {
      return shown(raw ?? "", style, "left");
    }

    case "b": {
      if (raw === null) return null;

      return shown(
        raw === "1" || raw === "true" ? "TRUE" : "FALSE",
        style,
        "center",
      );
    }

    case "e": {
      return shown(raw ?? "", style, "center");
    }

    case "d": {
      return raw === null ? null : dateCell(raw, style, context);
    }

    default: {
      return raw === null ? null : numberCell(raw, style, context);
    }
  }
}

interface Values {
  readonly values: Map<string, CellValue>;
  readonly lastRow: number;
  readonly lastColumn: number;
  readonly moreColumns: boolean;
}

function readValues(document: Document, context: WorkbookContext): Values {
  const values = new Map<string, CellValue>();
  let rowNumber = 0;
  let lastRow = 0;
  let lastColumn = 0;
  let moreColumns = false;

  for (const row of elementsByName(document, "row")) {
    rowNumber = Number(row.getAttribute("r")) || rowNumber + 1;

    if (rowNumber > SHEET_MAX_ROWS) break;

    let column = 0;

    for (const cell of Array.from(row.children)) {
      if (cell.localName !== "c") continue;

      column = columnOfReference(cell.getAttribute("r")) ?? column + 1;

      const value = cellValue(cell, context);

      if (value === null) continue;

      if (column > SHEET_MAX_COLUMNS) {
        moreColumns = true;
        continue;
      }

      values.set(`${rowNumber}:${column}`, value);
      lastRow = Math.max(lastRow, rowNumber);
      lastColumn = Math.max(lastColumn, column);
    }
  }

  return { values, lastRow, lastColumn, moreColumns };
}

function declaredWidths(
  document: Document,
): { min: number; max: number; width: number }[] {
  return elementsByName(document, "col").flatMap((col) => {
    const min = Number(col.getAttribute("min"));
    const max = Number(col.getAttribute("max"));
    const width = Number(col.getAttribute("width"));

    return Number.isInteger(min) && Number.isInteger(max) && width > 0
      ? [{ min, max, width }]
      : [];
  });
}

/** Reads a worksheet part into a `SheetModel`. */
export async function readSheet(
  zip: OfficeZip,
  path: string,
  context: WorkbookContext,
): Promise<SheetModel> {
  const text = await readSheetText(zip, path, {
    maxRows: SHEET_MAX_ROWS,
    maxMerges: SHEET_MAX_MERGES,
  });

  const document = parseXml(text.xml);

  const { values, lastRow, lastColumn, moreColumns } = readValues(
    document,
    context,
  );

  const merges = new MergeMap(SHEET_MAX_ROWS, SHEET_MAX_COLUMNS);

  for (const reference of text.mergeRefs) {
    const range = parseRange(reference);

    if (range !== null) merges.add(range);
  }

  const rows = Math.max(lastRow, merges.lastRow);
  const columns = Math.max(lastColumn, merges.lastColumn);

  const defaultWidth =
    Number(
      elementsByName(document, "sheetFormatPr")[0]?.getAttribute(
        "defaultColWidth",
      ),
    ) || null;

  return {
    columns: columnWidths(declaredWidths(document), defaultWidth, columns),
    rows: buildRows(values, merges, rows, columns),
    moreRows: text.moreRows,
    moreColumns,
  };
}
