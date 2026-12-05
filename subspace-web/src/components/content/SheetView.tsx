import { cn } from "cn";
import { useId, useRef, useState } from "react";

import { SheetPanel } from "./SheetPanel.tsx";
import { useWorkbook } from "./use-workbook.ts";
import { ViewerErrorCard } from "./ViewerErrorCard.tsx";
import { ViewerFileCard } from "./ViewerFileCard.tsx";
import { ViewerStatus } from "./ViewerStatus.tsx";

import type { KeyboardEvent } from "react";
import type { ViewerItem } from "./types.ts";

export interface SheetViewProps {
  readonly item: ViewerItem;
  readonly blob: Blob;
  readonly title: string;
  readonly downloading: boolean;
  readonly onDownload: () => void;
}

/**
 * An Excel workbook: a tab per visible worksheet and the selected sheet's
 * grid. The tabs move with the arrow keys (wrapping), Home and End, and
 * select with Enter or a click. Hidden and chart sheets are counted in a
 * note.
 */
export function SheetView({
  item,
  blob,
  title,
  downloading,
  onDownload,
}: SheetViewProps) {
  const [attempt, setAttempt] = useState(0);
  const state = useWorkbook(blob, attempt);
  const [selected, setSelected] = useState(0);
  const [focused, setFocused] = useState(0);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);
  const ids = useId();

  if (state.status === "loading")
    return <ViewerStatus text={`Loading ${title}…`} />;

  if (state.status === "failed")
    return (
      <ViewerFileCard
        item={item}
        title={title}
        reason={state.reason}
        downloading={downloading}
        onDownload={onDownload}
      />
    );

  if (state.status === "not-loaded")
    return (
      <ViewerErrorCard
        title={title}
        message="The preview didn’t load. Check your connection, then try again."
        onRetry={() => {
          setAttempt((count) => count + 1);
        }}
      />
    );

  const { workbook, limitNote, skippedNote } = state;
  const count = workbook.sheets.length;

  function moveFocus(index: number) {
    setFocused(index);
    tabs.current[index]?.focus();
  }

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const targets: Readonly<Record<string, number>> = {
      ArrowLeft: (index - 1 + count) % count,
      ArrowRight: (index + 1) % count,
      Home: 0,
      End: count - 1,
    };

    const target = targets[event.key];

    if (target === undefined) return;

    event.preventDefault();
    moveFocus(target);
  }

  return (
    <div
      // The viewer leaves the arrow keys to the tabs and the grid in here.
      data-sheet-view=""
      className="flex size-full flex-col p-3 sm:px-6 sm:pt-2 sm:pb-0"
    >
      {count === 0 ? (
        <p className="m-auto p-6 text-muted-foreground">
          This workbook has no sheets to show.
        </p>
      ) : (
        <>
          <div
            role="tablist"
            aria-label={`Sheets in ${title}`}
            className="flex shrink-0 gap-0.5 overflow-x-auto"
          >
            {workbook.sheets.map((sheet, index) => (
              <button
                key={sheet.name}
                ref={(element) => {
                  tabs.current[index] = element;
                }}
                id={`${ids}-tab-${index}`}
                type="button"
                role="tab"
                aria-selected={index === selected}
                aria-controls={`${ids}-panel`}
                tabIndex={index === focused ? 0 : -1}
                onClick={() => {
                  setSelected(index);
                  setFocused(index);
                }}
                onKeyDown={(event) => {
                  onTabKey(event, index);
                }}
                className={cn(
                  "max-w-[240px] shrink-0 truncate rounded-t-md border border-b-0 border-transparent px-3.5 py-1.5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
                  index === selected
                    ? "border-line bg-popover font-semibold text-foreground shadow-[inset_0_2px_0_var(--primary)]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {sheet.name}
              </button>
            ))}
          </div>
          <SheetPanel
            key={selected}
            workbook={workbook}
            index={selected}
            tabId={`${ids}-tab-${selected}`}
            panelId={`${ids}-panel`}
            limitNote={limitNote}
          />
        </>
      )}
      {skippedNote === null ? null : (
        <p className="viewer-note">{skippedNote}</p>
      )}
    </div>
  );
}
