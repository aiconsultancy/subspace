import { Suspense, lazy, useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { Drawer } from "@/components/patterns/Drawer.tsx";
import { DiscardFooter } from "@/components/patterns/DiscardFooter.tsx";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { Button } from "@/components/ui/button.tsx";
import { useSaveReviewDraft } from "@/integrations/documents/reviews.ts";
import { documentContentLimit } from "@/integrations/documents/types.ts";
import { placeProblem } from "@/pages/documents/place-problem.ts";

import type {
  ProjectDocument,
  ReviewState,
  SaveDraft,
} from "@/integrations/documents/types.ts";

const DraftFields = lazy(async () => {
  const module = await import("@/pages/documents/DraftFields.tsx");

  return { default: module.DraftFields };
});

interface EditorProps {
  readonly document: ProjectDocument;
  readonly state: ReviewState | undefined;
  readonly disabled: boolean;
  readonly copy?: Pick<SaveDraft, "title" | "content"> | undefined;
  readonly onSaved?: (() => void) | undefined;
  readonly onClose: () => void;
}

export function SharedEditor({
  document,
  state,
  copy,
  onClose,
  onSaved,
  disabled,
}: EditorProps) {
  const draft = state?.draft;
  const policyVersion = state?.policy.version;
  const save = useSaveReviewDraft(document.id);
  const number = draft?.number ?? 0;
  const current = draft && draft.status !== "approved" ? draft : document;

  // Only an explicit comparison may move the versions under unsaved edits.
  const [base, setBase] = useState({
    number,
    version: document.version,
    policy: policyVersion,
    title: (copy ?? current).title,
    content: (copy ?? current).content,
  });

  const [title, setTitle] = useState(base.title);
  const [content, setContent] = useState(base.content);

  const changed =
    base.number !== number ||
    base.version !== document.version ||
    base.policy !== policyVersion;

  const guard = useDiscardGuard({
    dirty: title !== base.title || content !== base.content,
    onClose: () => {
      if (!save.isPending) onClose();
    },
  });

  const blocked =
    disabled ||
    changed ||
    save.isPending ||
    !title.trim() ||
    content.length > documentContentLimit ||
    (title.trim() === document.title && content === document.content) ||
    (title.trim() === current.title &&
      content === current.content &&
      draft?.baseVersion === document.version &&
      draft.status !== "approved");

  return (
    <Drawer
      open
      size="lg"
      caption={document.title}
      title="Save a shared draft"
      onOpenChange={(open) => {
        if (!open && !save.isPending) guard.handleClose();
      }}
      footer={
        guard.asking ? (
          <DiscardFooter
            question="Discard your changes?"
            onKeep={guard.handleKeep}
            onDiscard={guard.handleDiscard}
          />
        ) : (
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={save.isPending}
              onClick={guard.handleClose}
            >
              Cancel
            </Button>
            <Button
              size="sm"
              disabled={blocked}
              onClick={() => {
                save.mutate(
                  {
                    draftNumber: base.number,
                    version: base.version,
                    title: title.trim(),
                    content,
                  },
                  {
                    onSuccess: () => {
                      onClose();
                      onSaved?.();
                    },
                  },
                );
              }}
            >
              {save.isPending ? "Saving…" : "Save shared draft"}
            </Button>
          </>
        )
      }
    >
      <div className="flex flex-col gap-4">
        <p>
          Contributors can read this copy. Your private draft stays private.
          Saving replaces any open request. The published revision stays in
          place.
        </p>
        {copy && draft && draft.status !== "approved" ? (
          <details>
            <summary className="cursor-pointer">
              Compare with shared draft {number} before replacing it
            </summary>
            <pre className="max-h-48 overflow-auto wrap-anywhere whitespace-pre-wrap">
              {draft.title}
              {"\n"}
              {draft.content}
            </pre>
          </details>
        ) : null}
        {state?.canEdit && changed ? (
          <Callout tone="warning">
            The review or document changed. Compare the latest text with yours.
            <pre className="my-2 max-h-48 overflow-auto wrap-anywhere whitespace-pre-wrap">
              {current.title}
              {"\n"}
              {current.content}
            </pre>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || save.isPending}
              onClick={() => {
                setBase({
                  ...base,
                  number,
                  version: document.version,
                  policy: policyVersion,
                });
                save.reset();
              }}
            >
              Keep my edits on the latest version
            </Button>
          </Callout>
        ) : null}
        {state?.canEdit ? null : (
          <Callout tone="warning">
            {document.archivedAt === null
              ? "Reviews are off."
              : "This document was archived."}{" "}
            Copy your text before closing the editor.
          </Callout>
        )}
        {save.error && !changed ? (
          <Callout tone="error">
            {placeProblem(save.error, "shared draft", {}).summary}
          </Callout>
        ) : null}
        {copy ? (
          <pre className="max-h-80 overflow-auto wrap-anywhere whitespace-pre-wrap">
            {title}
            {"\n"}
            {content}
          </pre>
        ) : (
          <Suspense fallback={<p>Loading editor…</p>}>
            <DraftFields
              title={title}
              content={content}
              locked={save.isPending}
              readOnly={!state?.canEdit}
              onTitle={setTitle}
              onContent={setContent}
            />
          </Suspense>
        )}
      </div>
    </Drawer>
  );
}
