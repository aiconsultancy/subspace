import { Link } from "@tanstack/react-router";

import { documentCaption } from "@/components/content/index.ts";
import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { CatalogueRowContents } from "./CatalogueRowContents.tsx";

import type { useCataloguePage } from "./use-catalogue-page.ts";

type Page = ReturnType<typeof useCataloguePage>;

const rowClass =
  "flex flex-col gap-1 px-4 py-3 no-underline hover:bg-hair hover:no-underline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring";

export function CatalogueResults({
  page,
  projectKey,
}: {
  readonly page: Page;
  readonly projectKey: string;
}) {
  const { data, list, paged, goToPage } = page;
  const next = data?.nextCursor;

  const catalogueSearch = {
    catalogueProject: projectKey,
    catalogueQ: page.query,
    catalogueCursor: page.cursor,
  };

  return (
    <>
      <RefreshNotice failed={data !== undefined && list.isRefetchError} />
      {data === undefined && list.isError ? (
        <ProblemState
          error={toApiError(list.error)}
          what="documents"
          onRetry={() => {
            void list.refetch();
          }}
        />
      ) : null}
      {data === undefined && !list.isError ? (
        <Skeleton variant="block" height={180} label="Loading documents" />
      ) : null}
      {data?.items.length === 0 ? (
        <EmptyState framed heading="No matching documents" />
      ) : null}
      {data?.items.length ? (
        <ul
          aria-label="Documents"
          className="divide-y divide-line rounded-lg border border-line bg-card"
        >
          {data.tab === "issue"
            ? data.items.map((item) => (
                <li key={item.id}>
                  <Link
                    to="/documents/$reference"
                    params={{ reference: item.reference }}
                    search={{ ...catalogueSearch, revision: item.revision }}
                    className={rowClass}
                  >
                    <CatalogueRowContents
                      title={item.title}
                      details={`${item.reference} · ${item.issueReference} · ${documentCaption({ typeName: item.subtype ?? item.type, revision: item.revision })}`}
                      archived={item.archived}
                    />
                  </Link>
                </li>
              ))
            : data.items.map((item) => (
                <li key={item.id}>
                  <Link
                    to="/projects/$projectKey/documents/$documentId"
                    params={{ projectKey, documentId: item.id }}
                    search={{
                      ...catalogueSearch,
                      revision: item.revisionNumber,
                    }}
                    className={rowClass}
                  >
                    <CatalogueRowContents
                      title={item.title}
                      details={documentCaption({
                        typeName: item.documentType?.name ?? null,
                        revision: item.revisionNumber,
                      })}
                      archived={item.archivedAt !== null}
                    />
                  </Link>
                </li>
              ))}
        </ul>
      ) : null}
      {paged || next ? (
        <nav
          aria-label="Document pages"
          className="flex flex-wrap items-center justify-end gap-2"
        >
          {paged ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                goToPage();
              }}
            >
              First page
            </Button>
          ) : null}
          {page.previousCursor === undefined ? null : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                goToPage(page.previousCursor ?? undefined);
              }}
            >
              Previous page
            </Button>
          )}
          {next ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                goToPage(next);
              }}
            >
              Next page
            </Button>
          ) : null}
        </nav>
      ) : null}
    </>
  );
}
