import { useLocation } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";

import type { EvidenceIssue } from "@/integrations/issues/types.ts";

import { AttachmentsPanel } from "./AttachmentsPanel.tsx";
import { IssueEvidencePanel } from "./IssueEvidencePanel.tsx";

import type {
  IssueEvidenceEditor,
  IssueEvidenceState,
} from "./use-issue-evidence-state.ts";

interface IssueEvidenceAndAttachmentsProps {
  readonly issue: EvidenceIssue;
  readonly canEdit: boolean;
  readonly evidence: IssueEvidenceState;
}

/** Evidence and attachments share the issue's page-level paste target. */
export function IssueEvidenceAndAttachments({
  issue,
  canEdit,
  evidence,
}: IssueEvidenceAndAttachmentsProps) {
  const [editor, setEditor] = useState<IssueEvidenceEditor | null>(null);
  const evidencePanel = useRef<HTMLDivElement>(null);

  const linkedToEvidence = useLocation({
    select: (location) => location.hash === "issue-evidence",
  });

  const panelVisible =
    evidence.status !== "unsupported" &&
    (evidence.status !== "ready" || canEdit || evidence.entries.length > 0);

  useEffect(() => {
    // The issue can finish loading after the router handles the fragment.
    const target = evidencePanel.current;

    if (
      linkedToEvidence &&
      panelVisible &&
      target &&
      "scrollIntoView" in target
    )
      target.scrollIntoView();
  }, [linkedToEvidence, panelVisible]);

  // Keep a missing entry's draft open so it can be added as new evidence.
  const editorAvailable =
    editor !== null &&
    canEdit &&
    evidence.status === "ready" &&
    (editor.kind === "new" ||
      evidence.entries.find(({ id }) => id === editor.entry.id)?.canEdit !==
        false);

  useEffect(() => {
    // Discard the selection so a later permission change cannot reopen it.
    // oxlint-disable-next-line react/set-state-in-effect
    if (editor !== null && !editorAvailable) setEditor(null);
  }, [editor, editorAvailable]);

  return (
    <>
      {panelVisible ? (
        <div ref={evidencePanel} id="issue-evidence" className="scroll-mt-20">
          <IssueEvidencePanel
            issue={issue}
            evidence={evidence}
            canEdit={canEdit}
            editor={editorAvailable ? editor : null}
            onEditorChange={setEditor}
          />
        </div>
      ) : null}
      <AttachmentsPanel
        issueKey={issue.identifier}
        canEdit={canEdit}
        pasteEnabled={!editorAvailable}
        note={
          panelVisible ? (
            <p className="text-[13px] text-muted-foreground">
              Working files stay here. Evidence is kept apart, above.
            </p>
          ) : null
        }
      />
    </>
  );
}
