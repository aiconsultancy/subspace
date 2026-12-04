import { cn } from "cn";

import { documentLabel } from "@/pages/projects/project-documents.ts";

import { DocumentThumb } from "./DocumentThumb.tsx";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface ViewerStripProps {
  readonly documents: readonly ProjectDocumentSummary[];
  readonly index: number;
  readonly onIndex: (index: number) => void;
}

/** The thumbnails along the bottom of the viewer, the current one outlined. */
export function ViewerStrip({ documents, index, onIndex }: ViewerStripProps) {
  return (
    <nav
      aria-label="All files in this list"
      className="flex justify-center gap-2 overflow-x-auto border-t border-line bg-background px-4 py-2"
    >
      {documents.map((document, position) => (
        <button
          key={document.id}
          type="button"
          aria-current={position === index ? "true" : undefined}
          title={document.title}
          onClick={() => {
            onIndex(position);
          }}
          className={cn(
            "rounded-md border-2 p-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring",
            position === index ? "border-primary" : "border-transparent",
          )}
        >
          <DocumentThumb label={documentLabel(document)} size="small" />
          <span className="sr-only">
            {`${document.title}, ${position + 1} of ${documents.length}`}
          </span>
        </button>
      ))}
    </nav>
  );
}
