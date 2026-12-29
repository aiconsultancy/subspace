import { useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDocumentReview } from "@/integrations/documents/reviews.ts";

import { reviewHomeKey } from "./review-home.ts";
import { ReviewPanel } from "./ReviewPanel.tsx";
import { UnsentFeedback } from "./UnsentFeedback.tsx";
import { SharedEditor } from "./SharedEditor.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface DocumentReviewProps {
  readonly document: ProjectDocument;
}

/** The local editor belongs to the document. Its remote review belongs to the current home. */
export function DocumentReview({ document }: DocumentReviewProps) {
  const { state, query, failed } = useDocumentReview(document);
  const [editing, setEditing] = useState(false);
  const scope = `${reviewHomeKey(document.home)}:${state?.policy.version}`;

  const refresh = () => {
    void query.refetch();
  };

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
      {!state && failed ? (
        <Callout tone="warning">
          Couldn’t load the review.{" "}
          <Button variant="link" onClick={refresh}>
            Try again
          </Button>
        </Callout>
      ) : null}
      {state && state.policy.mode !== "off" ? (
        <ReviewPanel
          key={scope}
          scope={scope}
          document={document}
          state={state}
          failed={failed}
          fetching={query.isFetching}
          onRefresh={refresh}
          onEdit={() => {
            setEditing(true);
          }}
        />
      ) : (
        <UnsentFeedback />
      )}
    </>
  );
}
