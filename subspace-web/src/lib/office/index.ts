/**
 * Word and Excel previews: zip safety limits on top of JSZip, an `.xlsx`
 * reader that gives a sheet model to render, Excel number formats, and the
 * checks, options and sanitiser for drawing a `.docx` with docx-preview.
 * Framework-free; JSZip loads on first use as its own chunk.
 */

export {
  DOCX_RENDER_OPTIONS,
  WORD_MAX_XML_BYTES,
  checkWordPackage,
  prepareWord,
  type DocxRenderOptions,
  type WordDocument,
} from "./docx.ts";

export {
  isInlineResource,
  isOpenableLink,
  sanitiseCss,
  sanitiseDocxDom,
  type SanitiseReport,
} from "./docx-sanitiser.ts";

export {
  OfficePreviewError,
  PreviewLoadError,
  previewFailure,
  type OfficeLimit,
} from "./errors.ts";

export { formatGeneral, roundDecimal } from "./decimal.ts";

export {
  BUILT_IN_FORMATS,
  builtInFormat,
  formatExcelNumber,
  isDateFormat,
} from "./number-format.ts";

export {
  OfficeZip,
  STOP_READING,
  loadJsZip,
  openOfficeZip,
  toBytes,
  type ChunkHandler,
  type OfficeData,
  type OpenOfficeZipOptions,
} from "./office-zip.ts";

export {
  MAX_DATE_SERIAL,
  isoToSerial,
  serialToCalendar,
} from "./serial-date.ts";

export {
  columnLabel,
  type SheetCell,
  type SheetColumn,
  type SheetModel,
  type SheetRow,
} from "./sheet-grid.ts";

export {
  SHEET_MAX_COLUMNS,
  SHEET_MAX_MERGES,
  SHEET_MAX_ROWS,
} from "./xlsx-sheet.ts";

export { type CellAlign } from "./xlsx-styles.ts";

export {
  SHEET_LIMIT_NOTE,
  readWorkbook,
  readWorkbookFromZip,
  skippedSheetsNote,
  type WorkbookModel,
} from "./xlsx-workbook.ts";

export {
  DEFAULT_ZIP_LIMITS,
  ZIP_MAX_COMPRESSION_RATIO,
  ZIP_MAX_ENTRIES,
  ZIP_MAX_EXPANDED_BYTES,
  ZIP_RATIO_FLOOR_BYTES,
  isUnsafeEntryName,
  readZipDirectory,
  type ZipEntryRecord,
  type ZipLimits,
} from "./zip-directory.ts";
