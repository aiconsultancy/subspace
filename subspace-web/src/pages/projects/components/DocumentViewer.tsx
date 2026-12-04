import { Link } from "@tanstack/react-router";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  documentCaption,
  documentLabel,
} from "@/pages/projects/project-documents.ts";

import { DocumentThumb } from "./DocumentThumb.tsx";
import { DocumentViewerStage } from "./DocumentViewerStage.tsx";
import { ViewerStrip } from "./ViewerStrip.tsx";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface DocumentViewerProps {
  readonly projectKey: string;
  readonly documents: readonly ProjectDocumentSummary[];
  /** The document shown, by position in `documents`. */
  readonly index: number;
  readonly onIndex: (index: number) => void;
  readonly onClose: () => void;
}

const round =
  "absolute top-1/2 z-10 size-10 -translate-y-1/2 rounded-full bg-background/90 shadow-md";

/**
 * Project documents in a modal viewer: the Markdown on a sheet, "Open page"
 * to the document's own page, and with several documents arrows, ← and →,
 * and a strip of thumbnails. Escape, Close or the backdrop closes it.
 */
export function DocumentViewer({
  projectKey,
  documents,
  index,
  onIndex,
  onClose,
}: DocumentViewerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [announce, setAnnounce] = useState("");
  const document = documents[index];
  const count = documents.length;

  const move = (to: number) => {
    const next = documents[to];

    if (next === undefined) return;

    onIndex(to);
    setAnnounce(`${next.title}, ${to + 1} of ${count}`);
  };

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.key === "ArrowLeft") move(index - 1);
    else if (event.key === "ArrowRight") move(index + 1);
  });

  /*
   * The native dialog is opened modal on mount. Arrow keys move through the
   * list, and a click on the backdrop (the dialog itself) closes it.
   */
  useEffect(() => {
    const element = dialog.current;

    if (!element) return;

    if (!element.open) element.showModal();

    const onKeyDown = (event: KeyboardEvent) => {
      onKey(event);
    };

    const onClick = (event: MouseEvent) => {
      if (event.target === element) element.close();
    };

    // The viewer is modal, so every arrow key while it is open is its own.
    const page = element.ownerDocument;

    page.addEventListener("keydown", onKeyDown);
    element.addEventListener("click", onClick);

    return () => {
      page.removeEventListener("keydown", onKeyDown);
      element.removeEventListener("click", onClick);
    };
  }, []);

  if (document === undefined) return null;

  const position = count > 1 ? `${index + 1} of ${count}` : null;

  return (
    <dialog
      ref={dialog}
      aria-labelledby="document-viewer-title"
      onClose={onClose}
      className="fixed inset-0 m-0 flex h-dvh max-h-none w-dvw max-w-none flex-col bg-pane/95 p-0 text-foreground backdrop:bg-overlay backdrop:backdrop-blur-sm"
    >
      <header className="flex items-center gap-3 border-b border-line bg-background px-4 py-2.5">
        <DocumentThumb label={documentLabel(document)} size="small" />
        <div className="flex min-w-0 flex-1 flex-col">
          <h2
            id="document-viewer-title"
            title={document.title}
            className="truncate font-semibold text-strong"
          >
            {document.title}
          </h2>
          <p className="truncate text-xs text-muted-foreground">
            {documentCaption(document)}
            {position === null ? null : (
              <>
                <span aria-hidden="true"> | {position}</span>
                <span className="sr-only">, {position}</span>
              </>
            )}
          </p>
        </div>
        <Button asChild size="sm">
          <Link
            to="/projects/$projectKey/documents/$documentId"
            params={{ projectKey, documentId: document.id }}
          >
            Open page
            <Icon name="chevronRight" />
          </Link>
        </Button>
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label="Close"
          title="Close (Esc)"
          onClick={() => {
            dialog.current?.close();
          }}
        >
          <Icon name="close" />
        </Button>
      </header>
      <p aria-live="polite" className="sr-only">
        {announce}
      </p>
      <div className="relative flex min-h-0 flex-1 overflow-auto p-4 sm:px-16 sm:py-8">
        <DocumentViewerStage
          key={document.id}
          projectKey={projectKey}
          document={document}
        />
        {count > 1 ? (
          <>
            <Button
              size="icon"
              variant="outline"
              aria-label="Previous"
              title="Previous (←)"
              disabled={index === 0}
              className={`${round} left-3`}
              onClick={() => {
                move(index - 1);
              }}
            >
              <Icon name="chevronLeft" />
            </Button>
            <Button
              size="icon"
              variant="outline"
              aria-label="Next"
              title="Next (→)"
              disabled={index === count - 1}
              className={`${round} right-3`}
              onClick={() => {
                move(index + 1);
              }}
            >
              <Icon name="chevronRight" />
            </Button>
          </>
        ) : null}
      </div>
      {count > 1 ? (
        <ViewerStrip documents={documents} index={index} onIndex={move} />
      ) : null}
    </dialog>
  );
}
