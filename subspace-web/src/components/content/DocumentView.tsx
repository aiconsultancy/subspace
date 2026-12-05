import { useProjectDocument } from "@/integrations/documents/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import { MarkdownBody } from "./MarkdownBody.tsx";
import { useViewerOwner } from "./viewer-markdown.ts";
import { ViewerErrorCard } from "./ViewerErrorCard.tsx";
import { ViewerStatus } from "./ViewerStatus.tsx";

import type { DocumentItem } from "./types.ts";

export interface DocumentViewProps {
  readonly document: DocumentItem;
}

/** A project document's Markdown, as its page shows it, on the sheet. */
export function DocumentView({ document }: DocumentViewProps) {
  const query = useProjectDocument(document.projectKey, document.id);
  const owner = useViewerOwner();

  if (query.data === undefined) {
    if (query.error === null)
      return <ViewerStatus text={`Loading ${document.title}…`} />;

    return (
      <ViewerErrorCard
        title={document.title}
        message={problemMessage(toApiError(query.error), "document")}
        onRetry={() => {
          void query.refetch();
        }}
      />
    );
  }

  return (
    <div className="size-full overflow-auto p-3 sm:p-6">
      <div className="mx-auto max-w-[860px] rounded-lg border border-line bg-popover px-4 py-[18px] shadow-sm sm:px-8 sm:py-7">
        <article aria-label={document.title}>
          {query.data.content.trim() === "" ? (
            <p className="text-muted-foreground">This document is empty.</p>
          ) : (
            <MarkdownBody source={query.data.content} owner={owner} />
          )}
        </article>
      </div>
    </div>
  );
}
