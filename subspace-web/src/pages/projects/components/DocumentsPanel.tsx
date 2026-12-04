import { useRef, useState } from "react";

import { DocumentTile } from "./DocumentTile.tsx";
import { DocumentViewer } from "./DocumentViewer.tsx";
import { panelClass, panelHeadingClass } from "./panel.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface DocumentsPanelProps {
  readonly projectKey: string;
  /** Every document of the project; archived ones are left out. */
  readonly documents: readonly ProjectDocumentSummary[];
}

/**
 * The project's documents as tiles. Choosing one opens the viewer over the
 * page; closing it returns focus to the tile of the document last shown.
 */
export function DocumentsPanel({ projectKey, documents }: DocumentsPanelProps) {
  const [open, setOpen] = useState<number | null>(null);
  const tiles = useRef<(HTMLButtonElement | null)[]>([]);
  const shown = documents.filter((document) => document.archivedAt === null);

  if (shown.length === 0) return null;

  return (
    <section
      aria-labelledby="documents-heading"
      className={`${panelClass} mb-4`}
    >
      <h3 id="documents-heading" className={`${panelHeadingClass} mb-3`}>
        Documents{" "}
        <span className="font-normal text-muted-foreground">
          {shown.length}
        </span>
      </h3>
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(156px,1fr))] gap-3">
        {shown.map((document, index) => (
          <li key={document.id} className="flex">
            <DocumentTile
              document={document}
              buttonRef={(element) => {
                tiles.current[index] = element;
              }}
              onOpen={() => {
                setOpen(index);
              }}
            />
          </li>
        ))}
      </ul>
      {open === null ? null : (
        <DocumentViewer
          projectKey={projectKey}
          documents={shown}
          index={open}
          onIndex={setOpen}
          onClose={() => {
            tiles.current[open]?.focus();
            setOpen(null);
          }}
        />
      )}
    </section>
  );
}
