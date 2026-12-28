import { cn } from "cn";

import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useChildDocuments } from "@/integrations/documents/tree.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import type { ReactNode } from "react";
import type { DocumentListItem } from "@/integrations/documents/types.ts";

interface ChildRowsProps {
  readonly projectKey: string;
  readonly parent: Pick<DocumentListItem, "id" | "title">;
  /** For a note in place of the rows: their indent. */
  readonly noteClass?: string | undefined;
  /** Draws the rows once they are read. */
  readonly children: (pages: readonly DocumentListItem[]) => ReactNode;
}

/** A page's child pages, read when it opens. */
export function ChildRows({
  projectKey,
  parent,
  noteClass,
  children,
}: ChildRowsProps) {
  const list = useChildDocuments(projectKey, parent.id);

  const note = cn(
    "flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-line py-2 pr-4 text-sm text-muted-foreground",
    noteClass,
  );

  if (list.data === undefined)
    return list.isError ? (
      <div role="alert" className={note}>
        <p>
          The child pages did not load.{" "}
          {problemMessage(toApiError(list.error), "document")}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void list.refetch();
          }}
        >
          Try again
        </Button>
      </div>
    ) : (
      <output className={note}>Loading child pages…</output>
    );

  return (
    <>
      {list.isRefetchError ? (
        <div className={note}>
          <RefreshNotice failed />
        </div>
      ) : null}
      <ul
        aria-label={`Child pages of ${parent.title}`}
        className="divide-y divide-line border-t border-line"
      >
        {children(list.data.items)}
      </ul>
    </>
  );
}
