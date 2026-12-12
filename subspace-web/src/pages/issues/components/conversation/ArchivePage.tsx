import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { ReactNode } from "react";
import type { Comment } from "@/integrations/issues/types.ts";
import type { Page } from "@/lib/api/pages.ts";
import type { UseQueryResult } from "@tanstack/react-query";
import type { CursorHistory } from "./use-cursor-history.ts";

interface ArchivePageProps {
  readonly query: UseQueryResult<Page<Comment>>;
  readonly navigation: CursorHistory;
  readonly label: string;
  readonly children: ReactNode;
}

/** Loading, retry and cursor navigation for a page of archived roots or replies. */
export function ArchivePage({
  query,
  navigation,
  label,
  children,
}: ArchivePageProps) {
  const nextCursor = query.data?.nextCursor ?? null;

  return (
    <div className="flex flex-col gap-2">
      {query.isError ? (
        <Callout tone="warning">
          Could not load {label}.{" "}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              void query.refetch();
            }}
          >
            Try again
          </Button>
        </Callout>
      ) : null}
      {query.isPending ? (
        <output className="text-[13px] text-muted-foreground">
          Loading {label}…
        </output>
      ) : null}
      {children}
      {navigation.hasPrevious || nextCursor !== null ? (
        <fieldset
          aria-label={`${label} pages`}
          className="flex flex-wrap gap-1"
        >
          <Button
            variant="outline"
            size="sm"
            disabled={!navigation.hasPrevious || query.isFetching}
            onClick={navigation.handlePrevious}
          >
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={nextCursor === null || query.isFetching}
            onClick={() => {
              if (nextCursor !== null) navigation.next(nextCursor);
            }}
          >
            Next
          </Button>
        </fieldset>
      ) : null}
    </div>
  );
}
