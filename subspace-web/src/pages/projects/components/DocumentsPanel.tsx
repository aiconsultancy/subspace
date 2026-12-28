import { useMemo } from "react";

import { DocumentTiles } from "@/components/content/index.ts";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { DocumentItem } from "@/components/content/index.ts";
import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface DocumentsPanelProps {
  readonly projectKey: string;
  /** Every document of the project (archived ones are left out); undefined while loading. */
  readonly documents: readonly ProjectDocumentSummary[] | undefined;
  /** The documents could not be read and there are none to show. */
  readonly failed: boolean;
  readonly onRetry: () => void;
}

/**
 * The project's documents as tiles. Choosing one opens the shared viewer
 * over the page, with the other documents a key away; closing it returns
 * focus to the tile of the document last shown. A failed read says so,
 * with Try again, rather than looking like a project without documents.
 */
export function DocumentsPanel({
  projectKey,
  documents,
  failed,
  onRetry,
}: DocumentsPanelProps) {
  const shown = useMemo(
    () =>
      (documents ?? []).flatMap((document): DocumentItem[] =>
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

  if (shown.length === 0 && !failed) return null;

  return (
    <Panel
      title="Documents"
      count={failed ? undefined : shown.length}
      className="mb-4"
    >
      {failed ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <p className="text-[13px] text-muted-foreground">
            The documents did not load.
          </p>
          <Button size="sm" variant="outline" onClick={onRetry}>
            Try again
          </Button>
        </div>
      ) : (
        <DocumentTiles documents={shown} label="Documents" />
      )}
    </Panel>
  );
}
