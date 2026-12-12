import { useId, useRef, useState } from "react";

import { Markdown } from "@/components/content/Markdown.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";

import { IssueEvidenceByline } from "./IssueEvidenceByline.tsx";
import { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";
import { IssueEvidenceGallery } from "./IssueEvidenceGallery.tsx";
import { IssueEvidenceForm } from "./IssueEvidenceForm.tsx";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

interface IssueEvidenceEntryProps {
  readonly entry: IssueEvidence;
  readonly issueKey: string;
  readonly canEdit: boolean;
  readonly editing: boolean;
  readonly editorOpen: boolean;
  readonly onEdit: (opener: HTMLButtonElement) => void;
  readonly onClose: () => void;
  readonly onRemoved: () => void;
}

/** One entry and its screenshot gallery, with actions for its editor. */
export function IssueEvidenceEntry({
  entry,
  issueKey,
  canEdit,
  editing,
  editorOpen,
  onEdit,
  onClose,
  onRemoved,
}: IssueEvidenceEntryProps) {
  const titleId = useId();
  const removeButton = useRef<HTMLButtonElement>(null);

  const [confirmVersion, setConfirmVersion] = useState<number | null>(null);

  const { busy, problem, removeEvidence } = useIssueEvidenceRemoval(
    issueKey,
    entry.id,
    onRemoved,
  );

  return (
    <article
      aria-labelledby={titleId}
      className="flex min-w-0 flex-col gap-2.5 py-3 last:pb-0"
    >
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h4
          id={titleId}
          className="min-w-0 flex-1 text-sm font-semibold wrap-anywhere text-strong"
        >
          {entry.title}
        </h4>
        {canEdit ? (
          <div className="flex gap-1">
            <Button
              size="xs"
              variant="ghost"
              disabled={busy || (editorOpen && !editing)}
              aria-expanded={editing}
              onClick={(event) => {
                onEdit(event.currentTarget);
              }}
            >
              Edit
            </Button>
            <Button
              ref={removeButton}
              size="xs"
              variant="ghost"
              disabled={busy || editing}
              onClick={() => {
                setConfirmVersion(entry.version);
              }}
            >
              Remove
            </Button>
          </div>
        ) : null}
      </div>
      <IssueEvidenceByline entry={entry} />
      {entry.note ? <Markdown source={entry.note} fileImages="link" /> : null}
      <IssueEvidenceGallery
        issueKey={issueKey}
        entry={entry}
        canEdit={canEdit}
        busy={busy}
        onRemoveImage={(mediaId) => {
          void removeEvidence({ mediaId });
        }}
      />
      {problem ? (
        <p role="alert" className="text-[13px] text-danger">
          {problem}
        </p>
      ) : null}
      {editing ? (
        <IssueEvidenceForm
          issueKey={issueKey}
          entry={entry}
          onClose={onClose}
        />
      ) : null}
      {canEdit ? (
        <ConfirmDialog
          open={confirmVersion !== null}
          question="Remove evidence?"
          description={
            <>
              “{entry.title}” and its screenshots will be permanently removed.
            </>
          }
          cancel="Cancel"
          confirm="Remove evidence"
          onCancel={() => {
            setConfirmVersion(null);
          }}
          onConfirm={() => {
            if (confirmVersion !== null)
              void removeEvidence({ version: confirmVersion });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            removeButton.current?.focus();
          }}
        />
      ) : null}
    </article>
  );
}
