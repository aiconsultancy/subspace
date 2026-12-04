import { Markdown } from "@/components/content/index.ts";
import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useProjectDocument } from "@/integrations/documents/queries.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { problemMessage } from "@/lib/api/messages.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

export interface DocumentViewerStageProps {
  readonly projectKey: string;
  readonly document: ProjectDocumentSummary;
}

/** The document's Markdown on a sheet, or its loading and failed states. */
export function DocumentViewerStage({
  projectKey,
  document,
}: DocumentViewerStageProps) {
  const query = useProjectDocument(projectKey, document.id);

  if (query.data !== undefined)
    return (
      <article
        aria-label={document.title}
        className="mx-auto w-full max-w-[820px] rounded-md border border-line bg-background p-6 shadow-lg sm:p-10"
      >
        {query.data.content.trim() === "" ? (
          <p className="text-muted-foreground">This document is empty.</p>
        ) : (
          <Markdown source={query.data.content} />
        )}
      </article>
    );

  if (query.error)
    return (
      <div
        role="alert"
        className="m-auto flex max-w-md flex-col items-center gap-2 rounded-lg border border-line bg-background p-6 text-center"
      >
        <Icon name="alert" size={28} className="text-muted-foreground" />
        <p className="font-semibold text-strong">{`${document.title} didn’t open`}</p>
        <p className="text-[13px] text-muted-foreground">
          {problemMessage(toApiError(query.error), "document")}
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => {
            void query.refetch();
          }}
        >
          Try again
        </Button>
      </div>
    );

  return (
    <output className="m-auto flex items-center gap-2 text-muted-foreground">
      <span
        aria-hidden="true"
        className="size-5 animate-spin rounded-full border-2 border-line border-t-primary"
      />
      {`Loading ${document.title}…`}
    </output>
  );
}
