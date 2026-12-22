import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

import { ProjectRevisionReader } from "./ProjectRevisionReader.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

import type { ProjectDocumentState } from "./use-project-document-page.ts";

export interface ProjectDocumentContentProps {
  readonly projectKey: string;
  readonly page: ProjectDocumentState;
  readonly document: ProjectDocument;
}

/** A loaded project document: its trail, notices and Markdown. */
export function ProjectDocumentContent({
  projectKey,
  page,
  document,
}: ProjectDocumentContentProps) {
  const { project, readOnly } = page;

  const refreshFailed =
    page.document.isRefetchError ||
    (page.snapshot !== undefined && page.selected.isRefetchError);

  return (
    <>
      <Breadcrumbs
        items={[
          { label: "Projects", to: "/projects" },
          {
            label:
              project === undefined
                ? projectKey
                : `${projectKey} · ${project.name}`,
            to: `/projects/${projectKey}`,
          },
          { label: document.title },
        ]}
      />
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
      />
    </>
  );
}
