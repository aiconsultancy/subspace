import type { CellAlign } from "./xlsx-styles.ts";

/**
 * Builds the grid a sheet view renders: every row from 1 to the last one
 * with something in it, each with the cells a merge does not cover, and
 * merged ranges as row and column spans. Merges are clipped to the visible
 * area; of ranges that overlap, the first declared wins.
 */

/** One shown cell. */
export interface SheetCell {
  /** 1 for column A. */
  readonly column: number;
  /** The text Excel shows; render it as text, never as HTML. */
  readonly text: string;
  readonly bold: boolean;
  readonly align: CellAlign;
  readonly rowSpan: number;
  readonly colSpan: number;
}

export interface SheetRow {
  /** 1 for the first row. */
  readonly number: number;
  readonly cells: readonly SheetCell[];
}

export interface SheetColumn {
  /** `A`, `B`, … `AX`. */
  readonly label: string;
  /** Approximate width in CSS pixels. */
  readonly width: number;
}

/** A sheet, ready to render. */
export interface SheetModel {
  readonly columns: readonly SheetColumn[];
  readonly rows: readonly SheetRow[];
  /** The sheet has rows past the row limit, which are not shown. */
  readonly moreRows: boolean;
  /** The sheet has values past the column limit, which are not shown. */
  readonly moreColumns: boolean;
}

/** A cell's value as the sheet shows it. */
export interface CellValue {
  readonly text: string;
  readonly bold: boolean;
  readonly align: CellAlign;
}

export interface CellRange {
  readonly top: number;
  readonly left: number;
  readonly bottom: number;
  readonly right: number;
}

/** The largest column Excel has, XFD. */
const MAX_EXCEL_COLUMN = 16_384;
const LETTERS = 26;
const CODE_A = 65;

/** A column's letters: 1 → A, 27 → AA. */
export function columnLabel(column: number): string {
  let label = "";
  let rest = column;

  while (rest > 0) {
    const remainder = (rest - 1) % LETTERS;

    label = String.fromCodePoint(CODE_A + remainder) + label;
    rest = Math.floor((rest - 1) / LETTERS);
  }

  return label;
}

/** A column number from letters (`AA` → 27), or `null` for anything else or past XFD. */
export function columnNumber(letters: string): number | null {
  if (!/^[A-Z]{1,3}$/iu.test(letters)) return null;

  let column = 0;

  for (const letter of letters.toUpperCase()) {
    column = column * LETTERS + (letter.codePointAt(0) ?? CODE_A) - CODE_A + 1;
  }

  return column <= MAX_EXCEL_COLUMN ? column : null;
}

/** The column of a cell reference such as `B7` or `$B$7`. */
export function columnOfReference(reference: string | null): number | null {
  const letters = /^\$?([A-Z]{1,3})\$?\d*$/iu.exec(reference ?? "")?.[1];

  return letters === undefined ? null : columnNumber(letters);
}

/** A range such as `A1:C3` (or a single cell), in order, or `null`. */
export function parseRange(reference: string): CellRange | null {
  const match = /^\$?([A-Z]{1,3})\$?(\d+)(?::\$?([A-Z]{1,3})\$?(\d+))?$/iu.exec(
    reference.trim(),
  );

  const left = columnNumber(match?.[1] ?? "");
  const top = Number(match?.[2]);
  const right = match?.[3] === undefined ? left : columnNumber(match[3]);
  const bottom = match?.[4] === undefined ? top : Number(match[4]);

  if (
    left === null ||
    right === null ||
    !Number.isInteger(top) ||
    top < 1 ||
    bottom < 1
  ) {
    return null;
  }

  return {
    top: Math.min(top, bottom),
    left: Math.min(left, right),
    bottom: Math.max(top, bottom),
    right: Math.max(left, right),
  };
}

/**
 * Which visible cells merges take: per-row running counts make each
 * overlap check cost one step per row, however wide the range.
 */
export class MergeMap {
  public lastRow = 0;
  public lastColumn = 0;
  private readonly rows: number;
  private readonly columns: number;
  private readonly occupied: Uint8Array;
  /** For each row, how many cells up to each column are taken. */
  private readonly counts: Uint16Array;
  private readonly anchors = new Map<
    number,
    { rowSpan: number; colSpan: number }
  >();

  public constructor(rows: number, columns: number) {
    this.rows = rows;
    this.columns = columns;
    this.occupied = new Uint8Array(rows * columns);
    this.counts = new Uint16Array(rows * (columns + 1));
  }

  /** Adds a merge, clipped to the visible area, unless it is off-screen or overlaps one already added. */
  public add(range: CellRange): boolean {
    if (range.top > this.rows || range.left > this.columns) return false;

    const bottom = Math.min(range.bottom, this.rows);
    const right = Math.min(range.right, this.columns);

    if (bottom === range.top && right === range.left) return false;

    for (let row = range.top; row <= bottom; row++) {
      if (this.taken(row, range.left, right) > 0) return false;
    }

    for (let row = range.top; row <= bottom; row++)
      this.fill(row, range.left, right);

    this.anchors.set(this.key(range.top, range.left), {
      rowSpan: bottom - range.top + 1,
      colSpan: right - range.left + 1,
    });
    this.lastRow = Math.max(this.lastRow, bottom);
    this.lastColumn = Math.max(this.lastColumn, right);

    return true;
  }

  /** The spans of a merge that starts at this cell, if one does. */
  public anchorAt(
    row: number,
    column: number,
  ): { rowSpan: number; colSpan: number } | undefined {
    return this.anchors.get(this.key(row, column));
  }

  /** True when a merge covers this cell. */
  public covers(row: number, column: number): boolean {
    if (row > this.rows || column > this.columns) return false;

    return this.occupied[this.key(row, column)] === 1;
  }

  private key(row: number, column: number): number {
    return (row - 1) * this.columns + (column - 1);
  }

  private taken(row: number, left: number, right: number): number {
    const base = (row - 1) * (this.columns + 1);

    return (
      (this.counts[base + right] ?? 0) - (this.counts[base + left - 1] ?? 0)
    );
  }

  private fill(row: number, left: number, right: number): void {
    for (let column = left; column <= right; column++)
      this.occupied[this.key(row, column)] = 1;

    const base = (row - 1) * (this.columns + 1);
    let running = 0;

    for (let column = 1; column <= this.columns; column++) {
      running += this.occupied[this.key(row, column)] ?? 0;
      this.counts[base + column] = running;
    }
  }
}

/** Every row from 1 to `lastRow`, with the cells merges leave and their spans. */
export function buildRows(
  values: ReadonlyMap<string, CellValue>,
  merges: MergeMap,
  lastRow: number,
  lastColumn: number,
): SheetRow[] {
  const rows: SheetRow[] = [];

  for (let number = 1; number <= lastRow; number++) {
    const cells: SheetCell[] = [];

    for (let column = 1; column <= lastColumn; column++) {
      const span = merges.anchorAt(number, column);

      if (span === undefined && merges.covers(number, column)) continue;

      const value = values.get(`${number}:${column}`);

      cells.push({
        column,
        text: value?.text ?? "",
        bold: value?.bold ?? false,
        align: value?.align ?? "left",
        rowSpan: span?.rowSpan ?? 1,
        colSpan: span?.colSpan ?? 1,
      });
    }

    rows.push({ number, cells });
  }

  return rows;
}

/** Excel's default column width, in characters. */
const DEFAULT_WIDTH = 8.43;
const PIXELS_PER_CHARACTER = 7;
const PADDING_PIXELS = 5;
const MIN_WIDTH = 24;
const MAX_WIDTH = 400;

/** Column widths in pixels from widths in characters (about 7 pixels each), within 24 to 400. */
export function columnWidths(
  declared: readonly { min: number; max: number; width: number }[],
  defaultWidth: number | null,
  count: number,
): SheetColumn[] {
  const widths = new Map<number, number>();

  for (const { min, max, width } of declared) {
    for (
      let column = Math.max(1, min);
      column <= Math.min(max, count);
      column++
    ) {
      widths.set(column, width);
    }
  }

  return Array.from({ length: count }, (_item, index) => {
    const characters = widths.get(index + 1) ?? defaultWidth ?? DEFAULT_WIDTH;
    const pixels = characters * PIXELS_PER_CHARACTER + PADDING_PIXELS;

    return {
      label: columnLabel(index + 1),
      width: Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, pixels))),
    };
  });
}
