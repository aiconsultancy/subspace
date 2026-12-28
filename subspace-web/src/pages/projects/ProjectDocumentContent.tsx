import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";
import { ChildPages } from "@/pages/documents/ChildPages.tsx";
import { DocumentPath } from "@/pages/documents/DocumentPath.tsx";
import { CatalogueReturn } from "@/pages/documents/components/CatalogueReturn.tsx";

import { ProjectRevisionReader } from "./ProjectRevisionReader.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { DocumentSearch } from "@/lib/document-search.ts";
import type { ProjectDocumentState } from "./use-project-document-page.ts";

export interface ProjectDocumentContentProps {
  readonly projectKey: string;
  readonly page: ProjectDocumentState;
  readonly document: ProjectDocument;
  readonly search: DocumentSearch;
}

/** A loaded project document: its trail, notices and Markdown. */
export function ProjectDocumentContent({
  projectKey,
  page,
  document,
  search,
}: ProjectDocumentContentProps) {
  const { project, readOnly } = page;

  const refreshFailed =
    page.document.isRefetchError ||
    (page.snapshot !== undefined && page.selected.isRefetchError);

  return (
    <>
      <CatalogueReturn search={search} />
      <DocumentPath document={document} search={search} openedIn={projectKey} />
      {readOnly && project ? (
        <ReadOnlyNotice initiative={project.name} />
      ) : null}
      {document.archivedAt === null ? null : (
        <Callout tone="info" className="mb-4">
          This document is archived.
        </Callout>
      )}
      <RefreshNotice failed={refreshFailed} />
      <ProjectRevisionReader
        projectKey={projectKey}
        document={document}
        page={page}
        below={
          <ChildPages
            projectKey={projectKey}
            document={document}
            search={search}
          />
        }
      />
    </>
  );
}
