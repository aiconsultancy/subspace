import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { DocumentColumns } from "@/pages/projects/DocumentColumns.tsx";
import { ProjectRevisionLine } from "@/pages/projects/ProjectRevisionLine.tsx";
import { projectDocumentDescription } from "@/pages/projects/project-documents.ts";
import { useDocumentPath } from "@/pages/projects/use-document-path.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";

interface UnplacedDocumentProps {
  readonly document: ProjectDocument;
  readonly search: DocumentSearch;
  /** What `?revision=` asks for, when that is not the latest. */
  readonly missing: number | string | null;
  readonly refreshFailed: boolean;
}

/**
 * The latest revision of a document in no project this person can open, such
 * as one that only an initiative holds. Editing needs a project.
 */
export function UnplacedDocument({
  document,
  search,
  missing,
  refreshFailed,
}: UnplacedDocumentProps) {
  const { title, revisionNumber: revision } = document;
  const path = useDocumentPath(document, search);

  return (
    <>
      <PageHeader
        title={title}
        description={projectDocumentDescription(
          document.home?.name ?? "No project",
          document,
        )}
      />
      <Breadcrumbs items={path} />
      {document.archivedAt === null ? null : (
        <Callout tone="info" className="mb-4">
          This document is archived.
        </Callout>
      )}
      {missing === null ? null : (
        <Callout tone="info" className="mb-4 wrap-anywhere">
          Revision {missing} isn’t available here. This is revision {revision},
          the latest.
        </Callout>
      )}
      <RefreshNotice failed={refreshFailed} />
      <DocumentColumns document={document} shown={document}>
        <ProjectRevisionLine
          shown={revision}
          latest={revision}
          savedAt={document.lastSavedAt}
          savedBy={document.lastSavedBy}
        />
      </DocumentColumns>
    </>
  );
}
