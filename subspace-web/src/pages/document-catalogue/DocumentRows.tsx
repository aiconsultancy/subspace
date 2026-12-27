import { DocumentRow } from "./DocumentRow.tsx";
import { catalogueListClass } from "./catalogue-classes.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface DocumentRowsProps {
  readonly label: string;
  readonly project: Project;
  readonly documents: readonly ProjectDocumentSummary[];
  readonly search: DocumentSearch;
}

/** Project documents as a flat list. */
export function DocumentRows({
  label,
  project,
  documents,
  search,
}: DocumentRowsProps) {
  return (
    <ul aria-label={label} className={catalogueListClass}>
      {documents.map((item) => (
        <DocumentRow
          key={item.id}
          project={project}
          document={item}
          search={search}
        />
      ))}
    </ul>
  );
}
