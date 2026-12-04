import { openOfficeZip } from "./office-zip.ts";
import {
  attributeByName,
  elementsByName,
  isOn,
  parseXml,
  readRelationships,
  relationshipsPath,
  resolvePart,
  stringItemText,
} from "./ooxml.ts";
import { columnLabel } from "./sheet-grid.ts";
import { SHEET_MAX_COLUMNS, SHEET_MAX_ROWS, readSheet } from "./xlsx-sheet.ts";
import { readCellStyles } from "./xlsx-styles.ts";

import type {
  OfficeData,
  OfficeZip,
  OpenOfficeZipOptions,
} from "./office-zip.ts";
import type { Relationship } from "./ooxml.ts";
import type { SheetModel } from "./sheet-grid.ts";
import type { WorkbookContext } from "./xlsx-sheet.ts";

/**
 * Reads an Excel workbook (`.xlsx`) for the viewer: the names of its
 * visible worksheets, and each sheet's grid when it is first asked for.
 * Hidden and very hidden sheets, chart, dialog and macro sheets, and sheets
 * whose part is missing are left out and counted.
 */

export interface WorkbookModel {
  /** The visible worksheets, in workbook order. */
  readonly sheets: readonly { readonly name: string }[];
  /** How many sheets are left out. */
  readonly skipped: number;
  /** A sheet's grid, read the first time it is asked for. A failed read fails again. */
  sheet: (index: number) => Promise<SheetModel>;
}

const OFFICE_DOCUMENT = "/officeDocument";
const WORKSHEET = "/worksheet";
const SHARED_STRINGS = "/sharedStrings";
const STYLES = "/styles";
const DEFAULT_WORKBOOK = "xl/workbook.xml";

async function relationshipsOf(
  zip: OfficeZip,
  partPath: string,
): Promise<Relationship[]> {
  const path = relationshipsPath(partPath);

  if (!zip.has(path)) return [];

  return readRelationships(parseXml(await zip.text(path)));
}

/** The package path of the first internal relationship of a type, if its part exists. */
function partOfType(
  zip: OfficeZip,
  base: string,
  relationships: readonly Relationship[],
  type: string,
): string | null {
  const relationship = relationships.find(
    (item) => item.type.endsWith(type) && !item.external,
  );

  const path =
    relationship === undefined ? null : resolvePart(base, relationship.target);

  return path !== null && zip.has(path) ? path : null;
}

interface SheetEntry {
  readonly name: string;
  readonly path: string;
}

function visibleSheets(
  zip: OfficeZip,
  workbookPath: string,
  workbook: Document,
  relationships: readonly Relationship[],
): { sheets: SheetEntry[]; skipped: number } {
  const byId = new Map(
    relationships.map((relationship) => [relationship.id, relationship]),
  );

  const sheets: SheetEntry[] = [];
  let skipped = 0;

  for (const element of elementsByName(workbook, "sheet")) {
    const relationship = byId.get(attributeByName(element, "id") ?? "");

    const path =
      relationship === undefined || relationship.external
        ? null
        : resolvePart(workbookPath, relationship.target);

    const state = element.getAttribute("state");
    const hidden = state === "hidden" || state === "veryHidden";

    if (
      hidden ||
      path === null ||
      !relationship?.type.endsWith(WORKSHEET) ||
      !zip.has(path)
    ) {
      skipped += 1;
      continue;
    }

    sheets.push({
      name: element.getAttribute("name") ?? `Sheet ${sheets.length + 1}`,
      path,
    });
  }

  return { sheets, skipped };
}

/** Reads a workbook from an opened package. */
export async function readWorkbookFromZip(
  zip: OfficeZip,
): Promise<WorkbookModel> {
  const root = await relationshipsOf(zip, "");

  const workbookPath =
    partOfType(zip, "", root, OFFICE_DOCUMENT) ?? DEFAULT_WORKBOOK;

  const workbook = parseXml(await zip.text(workbookPath));
  const relationships = await relationshipsOf(zip, workbookPath);

  const { sheets, skipped } = visibleSheets(
    zip,
    workbookPath,
    workbook,
    relationships,
  );

  const stringsPath = partOfType(
    zip,
    workbookPath,
    relationships,
    SHARED_STRINGS,
  );

  const stylesPath = partOfType(zip, workbookPath, relationships, STYLES);

  const context: WorkbookContext = {
    sharedStrings:
      stringsPath === null
        ? []
        : elementsByName(parseXml(await zip.text(stringsPath)), "si").map(
            (item) => stringItemText(item),
          ),
    styles:
      stylesPath === null
        ? []
        : readCellStyles(parseXml(await zip.text(stylesPath))),
    date1904: isOn(
      elementsByName(workbook, "workbookPr")[0]?.getAttribute("date1904") ??
        null,
    ),
  };

  const grids = new Map<number, Promise<SheetModel>>();

  return {
    sheets: sheets.map(({ name }) => ({ name })),
    skipped,
    sheet: async (index) => {
      const known = grids.get(index);

      if (known !== undefined) return known;

      const sheet = sheets[index];

      if (sheet === undefined)
        throw new RangeError(`The workbook has no sheet ${index}.`);

      const grid = readSheet(zip, sheet.path, context);

      grids.set(index, grid);

      return grid;
    },
  };
}

/** Opens an `.xlsx` file within the preview limits and reads its workbook. */
export async function readWorkbook(
  data: OfficeData,
  options: OpenOfficeZipOptions = {},
): Promise<WorkbookModel> {
  return readWorkbookFromZip(await openOfficeZip(data, options));
}

/** The note under a sheet that was cut short. */
export const SHEET_LIMIT_NOTE = `This shows the first ${SHEET_MAX_ROWS.toLocaleString("en-GB")} rows and columns A to ${columnLabel(SHEET_MAX_COLUMNS)} of each sheet. Download the file to see all of it.`;

/** The note about sheets left out, or `null` when none are. */
export function skippedSheetsNote(skipped: number): string | null {
  if (skipped <= 0) return null;

  return skipped === 1
    ? "1 hidden or chart sheet isn’t shown. Download the file to see it."
    : `${skipped} hidden or chart sheets aren’t shown. Download the file to see them.`;
}
