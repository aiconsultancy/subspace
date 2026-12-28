import { DocumentColumns } from "@/pages/projects/DocumentColumns.tsx";
import { ProjectRevisionLine } from "@/pages/projects/ProjectRevisionLine.tsx";

import { ChildPages } from "./ChildPages.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

/** The latest revision of a document read by its ID, and its child pages. */
export function UnplacedText({
  document,
  search,
}: {
  readonly document: ProjectDocument;
  readonly search: DocumentSearch;
}) {
  return (
    <DocumentColumns
      document={document}
      shown={document}
      below={<ChildPages document={document} search={search} />}
    >
      <ProjectRevisionLine
        shown={document.revisionNumber}
        latest={document.revisionNumber}
        savedAt={document.lastSavedAt}
        savedBy={document.lastSavedBy}
      />
    </DocumentColumns>
  );
}
