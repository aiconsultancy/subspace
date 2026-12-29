import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { closeFileViewer, moveFileViewer } from "./file-viewer-store.ts";
import { useViewerDialog } from "./use-viewer-dialog.ts";
import { useViewerItem } from "./use-viewer-item.ts";
import { ViewerBody } from "./ViewerBody.tsx";
import { ViewerHeader } from "./ViewerHeader.tsx";
import { ViewerStage } from "./ViewerStage.tsx";
import { ViewerTools } from "./ViewerTools.tsx";

import type { ViewerItem } from "./types.ts";

const ZOOM_FOR = { "zoom-in": "in", "zoom-out": "out", fit: "fit" } as const;

export interface FileViewerProps {
  readonly items: readonly ViewerItem[];
  readonly index: number;
}

/**
 * The file viewer: a modal dialog over the page showing one file or
 * document of a list, with the previous and next ones a key or a click
 * away. It closes on Escape, the close button, a click on the backdrop,
 * any navigation and any access reset; focus goes back to what opened it.
 */
export function FileViewer({ items, index }: FileViewerProps) {
  const dialog = useRef<HTMLDialogElement>(null);

  const [dialogElement, setDialogElement] = useState<HTMLDialogElement | null>(
    null,
  );

  // Reference cards for tiles in the viewer go inside its dialog.
  const attachDialog = useCallback((element: HTMLDialogElement | null) => {
    dialog.current = element;
    setDialogElement(element);
  }, []);

  const closeButton = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const current = useViewerItem(items, index);

  function move(to: number) {
    if (to < 0 || to >= items.length || to === index) return;

    current.clearDownload();
    flushSync(() => {
      moveFileViewer(to);
    });

    // Moving can disable or remove the focused control; keep the keys inside the viewer.
    const element = dialog.current;

    if (element !== null && !element.contains(document.activeElement))
      element.focus();
  }

  useViewerDialog(dialog, closeButton, current.choice === "image", (action) => {
    if (action === "previous") move(index - 1);
    else if (action === "next") move(index + 1);
    else {
      current.zoom(ZOOM_FOR[action]);

      if (action === "zoom-in") current.image.region.current?.focus();
    }
  });

  useLayoutEffect(() => {
    const element = dialog.current;

    if (
      items.length > 0 &&
      element?.open === true &&
      !element.contains(document.activeElement)
    )
      closeButton.current?.focus();
  }, [items]);

  const { item, title, image, download } = current;
  const { zoom: changeZoom, toggleSource, retry } = current;
  const { onToggle: toggleZoom } = image;

  if (item === undefined) return null;

  return (
    <dialog
      ref={attachDialog}
      aria-labelledby={titleId}
      tabIndex={-1}
      onCancel={(event) => {
        event.preventDefault();
        closeFileViewer();
      }}
      className="m-auto h-[calc(100dvh-48px)] max-h-none w-[min(1240px,100vw-2*max(24px,env(safe-area-inset-left),env(safe-area-inset-right)))] max-w-none overflow-hidden rounded-2xl border border-line bg-background p-0 text-foreground shadow-2xl outline-none animate-in duration-150 fade-in backdrop:bg-overlay backdrop:backdrop-blur-[4px] motion-reduce:animate-none max-sm:h-dvh max-sm:w-screen max-sm:rounded-none max-sm:border-0 max-sm:pt-[env(safe-area-inset-top)] max-sm:pb-[env(safe-area-inset-bottom)]"
    >
      <div className="flex size-full flex-col">
        <ViewerHeader
          item={item}
          titleId={titleId}
          title={title}
          summary={current.summary}
          index={index}
          count={items.length}
          tools={
            <ViewerTools
              item={item}
              choice={current.choice}
              zoom={image.zoom}
              onZoom={changeZoom}
              onToggleZoom={toggleZoom}
              showSource={current.showSource}
              onToggleSource={toggleSource}
              download={download}
            />
          }
          closeRef={closeButton}
          onClose={closeFileViewer}
        />
        <p aria-live="polite" className="sr-only">
          {items.length > 1 ? `${title}, ${index + 1} of ${items.length}` : ""}
        </p>
        {current.problem === null ? null : (
          <p
            role="alert"
            className="shrink-0 bg-danger/12 px-4 py-2 text-danger"
          >
            {current.problem}
          </p>
        )}
        <ViewerBody
          items={items}
          index={index}
          onMove={move}
          checkerboard={current.choice === "image"}
          cardHost={dialogElement}
        >
          <ViewerStage
            item={item}
            title={title}
            cardReason={current.cardReason}
            preview={current.preview}
            previewError={current.previewError}
            onRetry={retry}
            image={image}
            showSource={current.showSource}
            download={download}
          />
        </ViewerBody>
      </div>
    </dialog>
  );
}
