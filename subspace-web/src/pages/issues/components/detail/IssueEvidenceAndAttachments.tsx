import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import type { EvidenceIssue } from "@/integrations/issues/types.ts";

import { AttachmentsPanel } from "./AttachmentsPanel.tsx";
import { IssueAddRow } from "./IssueAddRow.tsx";
import { IssueEvidencePanel } from "./IssueEvidencePanel.tsx";

import { useIssueAttachments } from "./use-issue-attachments.ts";
import { addIds, useMovingFocus } from "./use-moving-focus.ts";
import { useRestoredEditor } from "./use-restored-editor.ts";
import type { IssueEvidenceState } from "./use-issue-evidence-state.ts";

const evidenceId = "issue-evidence";

interface IssueEvidenceAndAttachmentsProps {
  readonly issue: EvidenceIssue;
  readonly canEdit: boolean;
  readonly evidence: IssueEvidenceState;
  /** Set when the issue has no description and the person may write one. */
  readonly onAddDescription: (() => void) | undefined;
}

/**
 * The Add row, then evidence and attachments, which share the issue's
 * page-level paste target. A part that was read and has nothing in it is an
 * action in the row. One that is loading or failed says so in its own place.
 */
export function IssueEvidenceAndAttachments({
  issue,
  canEdit,
  evidence,
  onAddDescription,
}: IssueEvidenceAndAttachmentsProps) {
  const { editor, changeEditor } = useRestoredEditor(issue, canEdit, evidence);
  const files = useIssueAttachments(issue.identifier, canEdit, editor === null);
  const picker = useRef<HTMLInputElement>(null);
  const { handleFocus, handleBlur } = useMovingFocus();

  // The row appears once, complete, so its buttons do not move as reads finish.
  const [settled, setSettled] = useState(false);

  if (!settled && evidence.status !== "loading" && files.view !== "loading")
    setSettled(true);

  const noEvidence =
    canEdit &&
    evidence.status === "ready" &&
    evidence.entries.length === 0 &&
    !evidence.refreshFailed &&
    editor?.kind !== "edit";

  // Hidden, not removed: confirming the last entry's removal ends after it has gone.
  const evidenceClosed = noEvidence && editor === null;
  const noFiles = canEdit && files.view === "empty";

  const evidenceVisible =
    evidence.status !== "unsupported" &&
    (evidence.status !== "ready" || canEdit || evidence.entries.length > 0);

  const linkedToEvidence = useLocation({
    select: (location) => location.hash === evidenceId,
  });

  useEffect(() => {
    // Until every part is in, the page is too short to scroll to the target.
    const target = document.querySelector(`#${evidenceId}`);

    if (
      linkedToEvidence &&
      settled &&
      evidenceVisible &&
      target &&
      "scrollIntoView" in target
    )
      target.scrollIntoView();
  }, [linkedToEvidence, settled, evidenceVisible]);

  function handleAddEvidence() {
    changeEditor({ kind: "new" });
  }

  function handleAddFiles() {
    picker.current?.click();
  }

  function handleShowRemoved() {
    files.setRemovedOpen(true);
  }

  return (
    <div
      className="flex flex-col gap-4 empty:hidden"
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      {canEdit ? (
        <IssueAddRow
          id={evidenceClosed ? evidenceId : undefined}
          dragging={files.dragging}
          evidenceOpen={editor !== null}
          onAddDescription={settled ? onAddDescription : undefined}
          onAddEvidence={settled && noEvidence ? handleAddEvidence : undefined}
          onAddFiles={settled && noFiles ? handleAddFiles : undefined}
          onShowRemoved={settled && noFiles ? handleShowRemoved : undefined}
        />
      ) : null}
      {evidenceVisible ? (
        <div
          id={evidenceClosed ? undefined : evidenceId}
          hidden={evidenceClosed}
          className="scroll-mt-20"
        >
          <IssueEvidencePanel
            issue={issue}
            evidence={evidence}
            canEdit={canEdit}
            addButtonId={addIds.evidence}
            addInRow={noEvidence}
            editor={editor}
            onEditorChange={changeEditor}
          />
        </div>
      ) : null}
      <AttachmentsPanel
        issueKey={issue.identifier}
        files={files}
        canEdit={canEdit}
        picker={picker}
        note={
          evidenceVisible ? (
            <p className="text-[13px] text-muted-foreground">
              Working files stay here. Evidence is kept apart, above.
            </p>
          ) : null
        }
      />
    </div>
  );
}
