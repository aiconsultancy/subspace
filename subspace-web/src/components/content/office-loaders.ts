import { createContext } from "react";

import { PreviewLoadError } from "@/lib/office/errors.ts";

/**
 * The Word and Excel previewers load on first use, as their own chunks. A
 * failed load (offline, or a new deployment replaced the chunks) is a
 * `PreviewLoadError`, which the viewer offers to try again.
 */

async function loading<Module>(pending: Promise<Module>): Promise<Module> {
  try {
    return await pending;
  } catch (error) {
    throw new PreviewLoadError(error);
  }
}

/** The Word checks, the sanitiser and docx-preview. */
export async function loadWordPreview() {
  const [checks, sanitiser, renderer] = await Promise.all([
    loading(import("@/lib/office/docx.ts")),
    loading(import("@/lib/office/docx-sanitiser.ts")),
    loading(import("docx-preview")),
  ]);

  return {
    prepareWord: checks.prepareWord,
    options: checks.DOCX_RENDER_OPTIONS,
    sanitiseDocxDom: sanitiser.sanitiseDocxDom,
    renderAsync: renderer.renderAsync,
  };
}

/** The workbook reader. */
export async function loadWorkbookReader() {
  const workbook = await loading(import("@/lib/office/xlsx-workbook.ts"));

  return {
    readWorkbook: workbook.readWorkbook,
    limitNote: workbook.SHEET_LIMIT_NOTE,
    skippedSheetsNote: workbook.skippedSheetsNote,
  };
}

/** How the viewer loads its Word and Excel previewers. */
export interface OfficeLoaders {
  readonly loadWordPreview: typeof loadWordPreview;
  readonly loadWorkbookReader: typeof loadWorkbookReader;
}

/**
 * The loaders the viewer uses: the real chunks unless a test or preview
 * provides others, as `<OfficeLoadersContext value={loaders}>`.
 */
export const OfficeLoadersContext = createContext<OfficeLoaders>({
  loadWordPreview,
  loadWorkbookReader,
});
