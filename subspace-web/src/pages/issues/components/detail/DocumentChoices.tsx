import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { ShowMore } from "@/components/patterns/ShowMore.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import { DocumentChoice } from "./DocumentChoice.tsx";

import type { useDocumentSearch } from "@/integrations/documents/links.ts";

interface DocumentChoicesProps {
  readonly found: ReturnType<typeof useDocumentSearch>;
  /** What was searched for. */
  readonly term: string;
  readonly linkedIds: ReadonlySet<string>;
  readonly ticked: ReadonlySet<string>;
  /** The chosen documents are being linked. */
  readonly locked: boolean;
  /** No more documents can be ticked. */
  readonly full: boolean;
  readonly onTick: (id: string, ticked: boolean) => void;
}

/** What the picker's search found, page by page. */
export function DocumentChoices({
  found,
  term,
  linkedIds,
  ticked,
  locked,
  full,
  onTick,
}: DocumentChoicesProps) {
  const documents = found.data ?? [];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {found.isPending ? (
        <Skeleton variant="rows" count={5} label="Loading the documents" />
      ) : null}
      {found.isLoadingError ? (
        <ProblemState
          error={toApiError(found.error)}
          what="documents"
          onRetry={() => {
            void found.refetch();
          }}
        />
      ) : null}
      <output className="block text-sm text-muted-foreground empty:hidden">
        {found.data?.length === 0 ? "No matching documents" : null}
      </output>
      {documents.length === 0 ? null : (
        <ul
          aria-label="Documents"
          aria-busy={found.isPlaceholderData}
          className="divide-y divide-line overflow-hidden rounded-lg border border-line"
        >
          {documents.map((document) => (
            <DocumentChoice
              key={document.id}
              document={document}
              term={term}
              linked={linkedIds.has(document.id)}
              ticked={ticked.has(document.id)}
              disabled={locked || (full && !ticked.has(document.id))}
              onTick={onTick}
            />
          ))}
        </ul>
      )}
      <ShowMore
        hasMore={found.hasNextPage}
        loading={found.isFetchingNextPage}
        problem={
          found.isFetchNextPageError
            ? problemMessage(toApiError(found.error), "documents")
            : null
        }
        onMore={() => {
          void found.fetchNextPage();
        }}
      />
    </div>
  );
}
