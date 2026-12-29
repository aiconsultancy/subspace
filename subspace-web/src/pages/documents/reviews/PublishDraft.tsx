import { useState } from "react";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useDocumentReview } from "@/integrations/documents/reviews.ts";
import { reviewHomeKey } from "./review-home.ts";
import { SharedEditor } from "./SharedEditor.tsx";

import type {
  DraftState,
  ProjectDocument,
} from "@/integrations/documents/types.ts";
import type { useDraftWrite } from "@/integrations/documents/mutations.ts";

export interface PublishProps {
  readonly document: ProjectDocument | undefined;
  readonly confirmedHome: ProjectDocument["home"] | undefined;
  readonly onConfirmHome: (home: ProjectDocument["home"]) => void;
  readonly draft: DraftState["draft"];
  readonly disabled: boolean;
  readonly write: ReturnType<typeof useDraftWrite>;
  readonly onPublished: () => void;
}

/** A policy can change while the private editor is open. */
export function PublishDraft({
  document,
  confirmedHome,
  onConfirmHome,
  draft,
  disabled,
  write,
  onPublished,
}: PublishProps) {
  const review = useDocumentReview(document);
  const [sharing, setSharing] = useState(false);
  const [checking, setChecking] = useState<string | null>();
  const blocked = disabled || !draft || review.query.isFetching;
  const home = reviewHomeKey(document?.home ?? null);

  // An already open share drawer checks moves against its own snapshot.
  if (document && !sharing && home !== reviewHomeKey(confirmedHome ?? null))
    return (
      <>
        <Button
          size="sm"
          disabled={blocked}
          onClick={() => {
            setChecking(home);
          }}
        >
          Check new home
        </Button>
        <ConfirmDialog
          open={checking === home}
          question="Continue in the new home?"
          description={`This document moved to ${document.home?.name ?? "a new location"}. Publishing or sharing will make your changes visible there. Your draft stays private until you publish or share it.`}
          cancel="Cancel"
          confirm="Confirm new home"
          busy={blocked}
          onCancel={() => {
            setChecking(undefined);
          }}
          onConfirm={() => {
            setChecking(undefined);

            if (write.isError && write.variables.action === "publish")
              write.reset();
            onConfirmHome(document.home);
          }}
        />
      </>
    );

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
            {
              action: "publish",
              body: document
                ? { token: draft.token, documentVersion: document.version }
                : { token: draft.token },
            },
            { onSuccess: onPublished },
          );
      }}
    >
      Publish revision
    </Button>
  );
}
