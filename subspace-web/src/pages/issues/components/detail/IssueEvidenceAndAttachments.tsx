import { useEffect, useState } from "react";

import { AttachmentsPanel } from "./AttachmentsPanel.tsx";
import { IssueEvidencePanel } from "./IssueEvidencePanel.tsx";

import type {
  IssueEvidenceEditor,
  IssueEvidenceState,
} from "./use-issue-evidence-state.ts";

interface IssueEvidenceAndAttachmentsProps {
  readonly issueKey: string;
  readonly canEdit: boolean;
  readonly evidence: IssueEvidenceState;
}

/** Evidence and attachments share the issue's page-level paste target. */
export function IssueEvidenceAndAttachments({
  issueKey,
  canEdit,
  evidence,
}: IssueEvidenceAndAttachmentsProps) {
  const [editor, setEditor] = useState<IssueEvidenceEditor | null>(null);

  const panelVisible =
    evidence.status !== "unsupported" &&
    (evidence.status !== "ready" || canEdit || evidence.entries.length > 0);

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
        <IssueEvidencePanel
          issueKey={issueKey}
          evidence={evidence}
          canEdit={canEdit}
          editor={editorAvailable ? editor : null}
          onEditorChange={setEditor}
        />
      ) : null}
      <AttachmentsPanel
        issueKey={issueKey}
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
