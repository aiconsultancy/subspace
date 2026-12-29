import { useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { useDocumentReview } from "@/integrations/documents/reviews.ts";
import { SharedEditor } from "./SharedEditor.tsx";

import type {
  DraftState,
  ProjectDocument,
} from "@/integrations/documents/types.ts";
import type { useDraftWrite } from "@/integrations/documents/mutations.ts";

export interface PublishProps {
  readonly document: ProjectDocument | undefined;
  readonly draft: DraftState["draft"];
  readonly disabled: boolean;
  readonly write: ReturnType<typeof useDraftWrite>;
  readonly onPublished: () => void;
}

/** A policy can change while the private editor is open. */
export function PublishDraft({
  document,
  draft,
  disabled,
  write,
  onPublished,
}: PublishProps) {
  const review = useDocumentReview(document);
  const [sharing, setSharing] = useState(false);
  const blocked = disabled || !draft || review.query.isFetching;

  if (document && (review.state?.canEdit || sharing))
    return (
      <>
        <Button
          size="sm"
          disabled={blocked || review.failed}
          onClick={() => {
            setSharing(true);
          }}
        >
          Share a copy…
        </Button>
        {sharing && draft ? (
          <SharedEditor
            document={document}
            state={review.state}
            copy={draft}
            disabled={blocked || review.failed}
            onSaved={onPublished}
            onClose={() => {
              setSharing(false);
            }}
          />
        ) : null}
      </>
    );

  return (
    <Button
      size="sm"
      disabled={blocked}
      onClick={() => {
        if (draft)
          write.mutate(
            { action: "publish", body: { token: draft.token } },
            { onSuccess: onPublished },
          );
      }}
    >
      Publish revision
    </Button>
  );
}
