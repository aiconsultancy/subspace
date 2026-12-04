import { useMemo } from "react";

import { DocumentTiles } from "@/components/content/index.ts";

import { panelClass, panelHeadingClass } from "./panel.ts";

import type { DocumentItem } from "@/components/content/index.ts";
import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface DocumentsPanelProps {
  readonly projectKey: string;
  /** Every document of the project; archived ones are left out. */
  readonly documents: readonly ProjectDocumentSummary[];
}

/**
 * The project's documents as tiles. Choosing one opens the shared viewer
 * over the page, with the other documents a key away; closing it returns
 * focus to the tile of the document last shown.
 */
export function DocumentsPanel({ projectKey, documents }: DocumentsPanelProps) {
  const shown = useMemo(
    () =>
      documents.flatMap((document): DocumentItem[] =>
        document.archivedAt === null
          ? [
              {
                projectKey,
                id: document.id,
                title: document.title,
                typeName: document.documentType?.name ?? null,
                revision: document.revisionNumber,
              },
            ]
          : [],
      ),
    [projectKey, documents],
  );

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
      <DocumentTiles documents={shown} label="Documents" />
    </section>
  );
}
