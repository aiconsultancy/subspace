import { useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDocumentReview } from "@/integrations/documents/reviews.ts";

import { ReviewPanel } from "./ReviewPanel.tsx";
import { SharedEditor } from "./SharedEditor.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface DocumentReviewProps {
  readonly document: ProjectDocument;
}

/** The local editor survives archival even after the review read has stopped. */
export function DocumentReview({ document }: DocumentReviewProps) {
  const { state, query, failed } = useDocumentReview(document);
  const [editing, setEditing] = useState(false);

  const refresh = () => {
    void query.refetch();
  };

  if (!state && document.archivedAt === null)
    return failed ? (
      <Callout tone="warning">
        Couldn’t load the review.{" "}
        <Button variant="link" onClick={refresh}>
          Try again
        </Button>
      </Callout>
    ) : null;

  return (
    <>
      {editing ? (
        <SharedEditor
          document={document}
          state={state}
          disabled={!state?.canEdit || failed || query.isFetching}
          onClose={() => {
            setEditing(false);
          }}
        />
      ) : null}
      {state && state.policy.mode !== "off" ? (
        <ReviewPanel
          document={document}
          state={state}
          failed={failed}
          fetching={query.isFetching}
          onRefresh={refresh}
          onEdit={() => {
            setEditing(true);
          }}
        />
      ) : null}
    </>
  );
}
