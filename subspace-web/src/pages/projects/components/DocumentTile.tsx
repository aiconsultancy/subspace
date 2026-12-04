import {
  documentCaption,
  documentLabel,
} from "@/pages/projects/project-documents.ts";

import { DocumentThumb } from "./DocumentThumb.tsx";

import type { Ref } from "react";
import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface DocumentTileProps {
  readonly document: ProjectDocumentSummary;
  readonly onOpen: () => void;
  readonly buttonRef?: Ref<HTMLButtonElement>;
}

/** A project document as a tile; choosing it opens the viewer. */
export function DocumentTile({
  document,
  onOpen,
  buttonRef,
}: DocumentTileProps) {
  const caption = documentCaption(document);

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-haspopup="dialog"
      title={document.title}
      onClick={onOpen}
      className="flex w-full cursor-zoom-in flex-col overflow-hidden rounded-lg border border-line bg-background text-left hover:border-foreground/40 hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <span className="flex h-32 w-full items-center justify-center bg-card">
        <DocumentThumb label={documentLabel(document)} />
      </span>
      <span className="flex min-w-0 flex-col px-2.5 py-2">
        <span className="truncate text-[13px] font-semibold text-strong">
          {document.title}
          <span className="sr-only">,</span>
        </span>
        <span className="truncate text-xs text-muted-foreground">
          {caption}
        </span>
      </span>
    </button>
  );
}
