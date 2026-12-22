import { Link } from "@tanstack/react-router";

import { Markdown } from "@/components/content/index.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  panelClass,
  panelHeadingClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { isApiError, toApiError } from "@/lib/api/errors.ts";
import { revisionSearch } from "@/lib/document-search.ts";

import { ProjectRevisionList } from "./ProjectRevisionList.tsx";

import type { ProjectDocumentState } from "./use-project-document-page.ts";

interface ProjectRevisionReaderProps {
  readonly projectKey: string;
  readonly document: NonNullable<ProjectDocumentState["record"]>;
  readonly page: ProjectDocumentState;
}

/** A published project snapshot with its author, date and revision links. */
export function ProjectRevisionReader({
  projectKey,
  document,
  page,
}: ProjectRevisionReaderProps) {
  const { requested } = page;
  const latest = document.revisionNumber;
  const params = { projectKey, documentId: document.id };
  const shown = page.snapshot?.revisionNumber ?? latest;
  const record = page.snapshot ?? document;

  const entry =
    page.snapshot ?? page.revisions?.find((item) => item.number === shown);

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
        <h2 className={panelHeadingClass}>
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
    <div className="grid items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">
        <p className="text-[13px] text-muted-foreground">
          Revision {shown}
          {shown === latest ? ", the latest" : ` of ${latest}`}
          {entry === undefined ? null : (
            <>
              {" "}
              · {page.author(entry.authorUserId)} ·{" "}
              <DateText value={entry.createdAt} />
            </>
          )}
        </p>
        {shown === latest ? null : <p>{latestLink}</p>}
        <article aria-label={record.title} className={panelClass}>
          <h2 className="sr-only">{record.title}</h2>
          {record.content.trim() === "" ? (
            <p className="text-muted-foreground">This document is empty.</p>
          ) : (
            <Markdown source={record.content} />
          )}
        </article>
      </div>
      <ProjectRevisionList
        params={params}
        shown={shown}
        latest={latest}
        page={page}
      />
    </div>
  );
}
