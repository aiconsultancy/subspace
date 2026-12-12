import { useState } from "react";

import { useIssueEvidence } from "@/integrations/issues/queries.ts";
import { isApiError, toApiError, unlessGone } from "@/lib/api/errors.ts";

import { AttachmentsPanel } from "./AttachmentsPanel.tsx";
import { IssueEvidencePanel } from "./IssueEvidencePanel.tsx";

interface IssueEvidenceAndAttachmentsProps {
  readonly issueKey: string;
  readonly canEdit: boolean;
}

/** Evidence and attachments share the issue's page-level paste target. */
export function IssueEvidenceAndAttachments({
  issueKey,
  canEdit,
}: IssueEvidenceAndAttachmentsProps) {
  const [editor, setEditor] = useState<string | null>(null);
  const evidenceQuery = useIssueEvidence(issueKey);
  const evidence = unlessGone(evidenceQuery.data, evidenceQuery.error);

  const showEvidence =
    !isApiError(evidenceQuery.error, "notFound") &&
    (evidence === undefined || canEdit || evidence.length > 0);

  const editorAvailable =
    canEdit &&
    evidence !== undefined &&
    (editor === "new" ||
      evidence.some(
        ({ id, canEdit: canChange }) => canChange && id === editor,
      ));

  if (editor !== null && !editorAvailable) setEditor(null);

  return (
    <>
      {showEvidence ? (
        <IssueEvidencePanel
          issueKey={issueKey}
          entries={evidence}
          canEdit={canEdit}
          editor={editorAvailable ? editor : null}
          onEditorChange={setEditor}
          refreshFailed={evidenceQuery.isRefetchError}
          loadError={
            evidenceQuery.error === null
              ? null
              : toApiError(evidenceQuery.error)
          }
          onRetry={() => {
            void evidenceQuery.refetch();
          }}
        />
      ) : null}
      <AttachmentsPanel
        issueKey={issueKey}
        canEdit={canEdit}
        pasteEnabled={editor === null}
        showEvidence={showEvidence}
      />
    </>
  );
}
