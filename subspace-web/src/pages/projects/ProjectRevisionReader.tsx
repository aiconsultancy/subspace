import { Link } from "@tanstack/react-router";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  panelClass,
  panelHeadingClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { revisionSearch } from "@/lib/document-search.ts";

import { DocumentColumns } from "./DocumentColumns.tsx";
import { ProjectRevisionLine } from "./ProjectRevisionLine.tsx";
import { ProjectRevisionList } from "./ProjectRevisionList.tsx";

import type { DocumentColumnsProps } from "./DocumentColumns.tsx";
import type { ProjectDocumentState } from "./use-project-document-page.ts";

interface ProjectRevisionReaderProps extends Pick<
  DocumentColumnsProps,
  "below"
> {
  readonly projectKey: string;
  readonly document: NonNullable<ProjectDocumentState["record"]>;
  readonly page: ProjectDocumentState;
}

/** A published project snapshot with its author, date and revision links. */
export function ProjectRevisionReader({
  projectKey,
  document,
  page,
  below,
}: ProjectRevisionReaderProps) {
  const { requested } = page;
  const latest = document.revisionNumber;
  const params = { projectKey, documentId: document.id };
  const shown = page.snapshot?.number ?? latest;
  const record = page.snapshot ?? document;

  const { savedAt, savedBy } = page.snapshot ?? {
    savedAt: document.lastSavedAt,
    savedBy: document.lastSavedBy,
  };

  const missingRevision =
    page.older !== null && isApiError(page.selected.error, "notFound")
      ? String(page.older)
      : null;

  const missing =
    requested.kind === "invalid" ? requested.text : missingRevision;

  const latestLink = (
    <Link
      to="/projects/$projectKey/documents/$documentId"
      params={params}
      search={(previous) => revisionSearch(previous)}
      className={textLinkClass}
    >
      Read revision {latest}, the latest
    </Link>
  );

  if (missing !== null)
    return (
      <section className={panelClass}>
        <h2 className={`${panelHeadingClass} wrap-anywhere`}>
          Revision {missing} isn’t available
        </h2>
        <p className="mt-2">{latestLink}</p>
      </section>
    );

  if (page.older !== null && page.snapshot === undefined)
    return page.selected.error === null ? (
      <Skeleton variant="block" height={320} label="Loading the revision" />
    ) : (
      <ProblemState
        error={toApiError(page.selected.error)}
        what="revision"
        onRetry={page.handleRetry}
      />
    );

  return (
    <DocumentColumns
      document={document}
      shown={record}
      latest={shown === latest}
      below={below}
      revisions={
        <ProjectRevisionList
          params={params}
          shown={shown}
          latest={latest}
          page={page}
        />
      }
    >
      <ProjectRevisionLine
        shown={shown}
        latest={latest}
        savedAt={savedAt}
        savedBy={savedBy}
      />
      {shown === latest ? null : <p>{latestLink}</p>}
    </DocumentColumns>
  );
}
