import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useRemoveIssueEvidence } from "@/integrations/issues/mutations.ts";

import type {
  EvidenceIssue,
  IssueEvidence,
} from "@/integrations/issues/types.ts";
import type { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

interface IssueEvidenceEntryRemovalProps {
  readonly issue: EvidenceIssue;
  readonly removal: ReturnType<typeof useIssueEvidenceRemoval<IssueEvidence>>;
}

/** Keeps the confirmation mounted when a successful write removes its entry. */
export function IssueEvidenceEntryRemoval({
  issue,
  removal,
}: IssueEvidenceEntryRemovalProps) {
  const mutation = useRemoveIssueEvidence(issue);

  return (
    <>
      {removal.problem ? (
        <p role="alert" className="text-[13px] text-danger">
          {removal.problem}
        </p>
      ) : null}
      <ConfirmDialog
        open={removal.selection !== null}
        busy={removal.busy}
        question="Remove evidence?"
        description={
          <>
            “{removal.selection?.title}” and its screenshots will be permanently
            removed.
          </>
        }
        cancel="Cancel"
        confirm="Remove evidence"
        onCancel={removal.handleDismiss}
        onConfirm={(event) => {
          event.preventDefault();

          void removal.remove(async ({ id, version }) =>
            mutation.mutateAsync({ evidenceId: id, version }),
          );
        }}
        onCloseAutoFocus={removal.handleRestoreFocus}
      />
    </>
  );
}
