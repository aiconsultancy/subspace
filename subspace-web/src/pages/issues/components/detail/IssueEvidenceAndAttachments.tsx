import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef } from "react";

import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";

import { AttachmentsPanel } from "./AttachmentsPanel.tsx";
import { IssueAddRow } from "./IssueAddRow.tsx";
import { IssueEvidencePanel } from "./IssueEvidencePanel.tsx";

import { useIssueAttachments } from "./use-issue-attachments.ts";
import { addIds, useMovingFocus } from "./use-moving-focus.ts";
import { useRestoredEditor } from "./use-restored-editor.ts";
import type {
  EvidenceIssue,
  IssueEvidenceState,
} from "./use-issue-evidence-state.ts";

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
 * page-level paste target. The row stands in for a part while it first loads,
 * and while it was last read as empty.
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

  const evidenceLoading = evidence.status === "loading" && !evidence.retrying;
  const filesLoading = files.view === "loading";

  const noEvidence =
    canEdit &&
    evidence.status === "ready" &&
    evidence.entries.length === 0 &&
    editor?.kind !== "edit";

  // Hidden, not removed: confirming the last entry's removal ends after it has gone.
  const evidenceClosed = noEvidence && editor === null;
  const noFiles = canEdit && files.view === "empty";

  const evidenceVisible =
    !evidenceLoading &&
    evidence.status !== "unsupported" &&
    (evidence.status !== "ready" || canEdit || evidence.entries.length > 0);

  const settled = !evidenceLoading && !filesLoading;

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
    <div className="contents" onFocus={handleFocus} onBlur={handleBlur}>
      <IssueAddRow
        id={evidenceLoading || evidenceClosed ? evidenceId : undefined}
        canEdit={canEdit}
        drop={files.rowDrop}
        evidenceLoading={evidenceLoading}
        filesLoading={filesLoading}
        evidenceOpen={editor !== null}
        onAddDescription={onAddDescription}
        onAddEvidence={noEvidence ? handleAddEvidence : undefined}
        onAddFiles={noFiles ? handleAddFiles : undefined}
        onShowRemoved={noFiles ? handleShowRemoved : undefined}
      />
      <RefreshNotice
        failed={
          (noEvidence && evidence.refreshFailed) ||
          (files.view === "empty" && files.attachments.isRefetchError)
        }
      />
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
          evidenceVisible && !evidenceClosed ? (
            <p className="text-[13px] text-muted-foreground">
              Working files stay here. Evidence is kept apart, above.
            </p>
          ) : null
        }
      />
    </div>
  );
}
