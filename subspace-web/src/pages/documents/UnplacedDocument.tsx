import { Callout } from "@/components/patterns/Callout.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { DocumentColumns } from "@/pages/projects/DocumentColumns.tsx";
import { ProjectRevisionLine } from "@/pages/projects/ProjectRevisionLine.tsx";
import { projectDocumentDescription } from "@/pages/projects/project-documents.ts";

import { ChildPages } from "./ChildPages.tsx";
import { DocumentActions } from "./DocumentActions.tsx";
import { DocumentSidebarButton } from "./DocumentSidebarButton.tsx";
import { DocumentPath } from "./DocumentPath.tsx";

import type { ChildPagesProps } from "./ChildPages.tsx";

interface UnplacedDocumentProps extends Pick<
  ChildPagesProps,
  "document" | "search"
> {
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

  return (
    <>
      <PageHeader
        title={title}
        description={projectDocumentDescription(
          document.home?.name ?? "No project",
          document,
        )}
        actions={
          <>
            <DocumentActions document={document} />
            <DocumentSidebarButton documentId={document.id} />
          </>
        }
      />
      <DocumentPath document={document} search={search} />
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
      <DocumentColumns
        document={document}
        shown={document}
        latest
        below={<ChildPages document={document} search={search} />}
      >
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
