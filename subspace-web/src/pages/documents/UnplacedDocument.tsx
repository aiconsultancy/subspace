import { getRouteApi } from "@tanstack/react-router";

import { Markdown } from "@/components/content/index.ts";
import { Callout } from "@/components/patterns/Callout.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { panelClass } from "@/components/patterns/classes.ts";
import { ProjectRevisionLine } from "@/pages/projects/ProjectRevisionLine.tsx";
import { projectDocumentDescription } from "@/pages/projects/project-documents.ts";
import { useTabTitle } from "@/pages/projects/use-tab-title.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

const routeId = "/_shell/documents/$reference";
const route = getRouteApi(routeId);

interface UnplacedDocumentProps {
  readonly document: ProjectDocument;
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
  missing,
  refreshFailed,
}: UnplacedDocumentProps) {
  const { title, content, revisionNumber: revision } = document;

  useTabTitle(routeId, route.useLoaderData().title, title);

  return (
    <>
      <PageHeader
        title={title}
        description={projectDocumentDescription(
          document.home?.name ?? "No project",
          document,
        )}
      />
      {document.archivedAt === null ? null : (
        <Callout tone="info" className="mb-4">
          This document is archived.
        </Callout>
      )}
      {missing === null ? null : (
        <Callout tone="info" className="mb-4">
          Revision {missing} can’t be shown here, because this document is in no
          project you can open. This is revision {revision}, the latest.
        </Callout>
      )}
      <RefreshNotice failed={refreshFailed} />
      <div className="flex flex-col gap-4">
        <ProjectRevisionLine
          shown={revision}
          latest={revision}
          savedAt={document.lastSavedAt}
          savedBy={document.lastSavedBy}
        />
        <article aria-label={title} className={panelClass}>
          <Markdown source={content} />
        </article>
      </div>
    </>
  );
}
