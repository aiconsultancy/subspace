import { DocumentRow } from "./DocumentRow.tsx";
import { catalogueListClass } from "./catalogue-classes.ts";

import type { ReactNode } from "react";
import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface DocumentRowsProps {
  readonly label: string;
  readonly project: Project;
  readonly documents: readonly ProjectDocumentSummary[];
  readonly search: DocumentSearch;
  /** Draws a document's menu, at the end of its row. */
  readonly children?: (document: ProjectDocumentSummary) => ReactNode;
}

/** Project documents as a flat list. */
export function DocumentRows({
  label,
  project,
  documents,
  search,
  children,
}: DocumentRowsProps) {
  return (
    <ul aria-label={label} className={catalogueListClass}>
      {documents.map((item) => (
        <DocumentRow
          key={item.id}
          project={project}
          document={item}
          search={search}
        >
          {children?.(item)}
        </DocumentRow>
      ))}
    </ul>
  );
}
