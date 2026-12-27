import { Link } from "@tanstack/react-router";

import { DateText } from "@/components/patterns/DateText.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import {
  panelClass,
  panelHeadingClass,
  textLinkClass,
} from "@/components/patterns/classes.ts";
import { revisionSearch } from "@/lib/document-search.ts";

import { savedByName } from "./project-documents.ts";

import type { ProjectDocumentState } from "./use-project-document-page.ts";

/** The project document reader's list of published revisions. */
export function ProjectRevisionList({
  params,
  shown,
  latest,
  page,
}: {
  readonly params: { readonly projectKey: string; readonly documentId: string };
  readonly shown: number;
  readonly latest: number;
  readonly page: Pick<ProjectDocumentState, "history" | "revisions">;
}) {
  return (
    <aside
      aria-label="Revisions"
      className={`${panelClass} min-[981px]:sticky min-[981px]:top-4`}
    >
      <h2 className={panelHeadingClass}>Revisions</h2>
      {page.revisions === undefined ? (
        page.history.isError ? (
          <p className="mt-2 text-muted-foreground">
            The revision list did not load.
          </p>
        ) : (
          <Skeleton count={3} label="Loading the revisions" />
        )
      ) : (
        <>
          <RefreshNotice failed={page.history.isRefetchError} />
          <ol className="mt-2 list-none text-[13px]">
            {page.revisions.map((revision) => (
              <li
                key={revision.number}
                className="flex flex-wrap items-baseline gap-x-2 border-b border-line py-1.5 last:border-b-0"
              >
                <Link
                  to="/projects/$projectKey/documents/$documentId"
                  params={params}
                  search={(previous) =>
                    revisionSearch(
                      previous,
                      revision.number === latest ? undefined : revision.number,
                    )
                  }
                  activeOptions={{ exact: true }}
                  aria-current={revision.number === shown ? "page" : undefined}
                  className={textLinkClass}
                >
                  Revision {revision.number}
                </Link>
                <span>{savedByName(revision.savedBy)}</span>
                <span className="ml-auto text-muted-foreground">
                  <DateText value={revision.savedAt} />
                </span>
              </li>
            ))}
          </ol>
        </>
      )}
    </aside>
  );
}
