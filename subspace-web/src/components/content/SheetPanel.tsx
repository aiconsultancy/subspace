import { memo } from "react";

import { SheetGrid } from "./SheetGrid.tsx";
import { useSheet } from "./use-workbook.ts";
import { ViewerStatus } from "./ViewerStatus.tsx";

import type { WorkbookModel } from "@/lib/office/xlsx-workbook.ts";

export interface SheetPanelProps {
  readonly workbook: WorkbookModel;
  readonly index: number;
  readonly tabId: string;
  readonly panelId: string;
  /** The note under a sheet that was cut short. */
  readonly limitNote: string;
}

function SheetPanelContent({
  workbook,
  index,
  tabId,
  panelId,
  limitNote,
}: SheetPanelProps) {
  const state = useSheet(workbook, index);
  const name = workbook.sheets[index]?.name ?? "";

  return (
    <div
      id={panelId}
      role="tabpanel"
      aria-labelledby={tabId}
      className="flex min-h-0 flex-1 flex-col"
    >
      {state.status === "loading" ? (
        <ViewerStatus text={`Loading ${name}…`} />
      ) : null}
      {state.status === "failed" ? (
        <p className="m-auto max-w-[44ch] p-6 text-center text-muted-foreground">
          {state.message}
        </p>
      ) : null}
      {state.status === "ready" && state.sheet.rows.length === 0 ? (
        <p className="m-auto p-6 text-muted-foreground">This sheet is empty.</p>
      ) : null}
      {state.status === "ready" && state.sheet.rows.length > 0 ? (
        <>
          <SheetGrid name={name} sheet={state.sheet} />
          {state.sheet.moreRows || state.sheet.moreColumns ? (
            <p className="viewer-note">{limitNote}</p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/** The selected sheet: loading, its grid, or why it cannot show. */
export const SheetPanel = memo(SheetPanelContent);
