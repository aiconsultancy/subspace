import { Link } from "@tanstack/react-router";

import { textLinkClass } from "@/components/patterns/classes.ts";

import type { DocumentSearch } from "@/lib/document-search.ts";

/** Back to the exact project, tab, search and page that opened the reader. */
export function CatalogueReturn({
  search,
  issue = false,
}: {
  readonly search: DocumentSearch;
  readonly issue?: boolean;
}) {
  if (search.catalogueProject === undefined) return null;

  return (
    <div className="mb-3 text-sm">
      <Link
        to={
          search.catalogueInProject
            ? "/projects/$projectKey/documents"
            : "/documents"
        }
        params={{ projectKey: search.catalogueProject }}
        search={{
          project: search.catalogueInProject
            ? undefined
            : search.catalogueProject,
          tab: search.catalogueTab ?? (issue ? "issue" : undefined),
          q: search.catalogueQ,
          cursor: search.catalogueCursor,
        }}
        className={textLinkClass}
      >
        Back to Documents
      </Link>
    </div>
  );
}
