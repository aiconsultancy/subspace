import { use, useEffect, useState } from "react";

import { OfficePreviewError, previewFailure } from "@/lib/office/errors.ts";

import { OfficeLoadersContext } from "./office-loaders.ts";

import type { SheetModel } from "@/lib/office/sheet-grid.ts";
import type { WorkbookModel } from "@/lib/office/xlsx-workbook.ts";

/** A workbook being read for the viewer. */
export type WorkbookState =
  | { readonly status: "failed"; readonly reason: "too-big" | "unreadable" }
  | { readonly status: "loading" }
  | { readonly status: "not-loaded" }
  | {
      readonly status: "ready";
      readonly workbook: WorkbookModel;
      readonly limitNote: string;
      readonly skippedNote: string | null;
    };

/** One sheet's grid being read. */
export type SheetState =
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly sheet: SheetModel };

/** Reads a workbook from fetched bytes; `attempt` reads it again after a failed load. */
export function useWorkbook(blob: Blob, attempt: number): WorkbookState {
  const [state, setState] = useState<{
    readonly attempt: number;
    readonly workbook: WorkbookState;
  }>({ attempt, workbook: { status: "loading" } });

  const { loadWorkbookReader } = use(OfficeLoadersContext);

  useEffect(() => {
    let live = true;

    async function read(): Promise<WorkbookState> {
      try {
        const reader = await loadWorkbookReader();
        const workbook = await reader.readWorkbook(blob);

        return {
          status: "ready",
          workbook,
          limitNote: reader.limitNote,
          skippedNote: reader.skippedSheetsNote(workbook.skipped),
        };
      } catch (error) {
        const reason = previewFailure(error);

        return reason === null
          ? { status: "not-loaded" }
          : { status: "failed", reason };
      }
    }

    async function show() {
      const workbook = await read();

      if (live) setState({ attempt, workbook });
    }

    void show();

    return () => {
      live = false;
    };
  }, [blob, attempt, loadWorkbookReader]);

  return state.attempt === attempt ? state.workbook : { status: "loading" };
}

function sheetFailure(error: unknown) {
  return error instanceof OfficePreviewError && error.reason === "too-big"
    ? "This sheet is too big to preview here. Download the file to see it."
    : "Subspace couldn’t read this sheet. Download the file to see it.";
}

/** Reads one sheet's grid when it is first shown. */
export function useSheet(workbook: WorkbookModel, index: number): SheetState {
  const [state, setState] = useState<{
    readonly index: number;
    readonly sheet: SheetState;
  }>({ index, sheet: { status: "loading" } });

  useEffect(() => {
    let live = true;

    async function read(): Promise<SheetState> {
      try {
        return { status: "ready", sheet: await workbook.sheet(index) };
      } catch (error) {
        return { status: "failed", message: sheetFailure(error) };
      }
    }

    async function show() {
      const sheet = await read();

      if (live) setState({ index, sheet });
    }

    void show();

    return () => {
      live = false;
    };
  }, [workbook, index]);

  return state.index === index ? state.sheet : { status: "loading" };
}
