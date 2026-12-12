import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useRemoveIssueEvidence } from "@/integrations/issues/mutations.ts";

import { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

import type { RefObject } from "react";
import type { IssueEvidence } from "@/integrations/issues/types.ts";

export interface EntryConfirmation {
  readonly entry: IssueEvidence;
  readonly opener: HTMLButtonElement;
  readonly open: boolean;
}

interface IssueEvidenceEntryRemovalProps {
  readonly issueKey: string;
  readonly selection: EntryConfirmation | null;
  readonly canEdit: boolean;
  readonly fallback: RefObject<HTMLButtonElement | null>;
  readonly onClose: () => void;
}

/** Keeps the confirmation mounted when a successful write removes its entry. */
export function IssueEvidenceEntryRemoval({
  issueKey,
  selection,
  canEdit,
  fallback,
  onClose,
}: IssueEvidenceEntryRemovalProps) {
  const mutation = useRemoveIssueEvidence(issueKey);
  const { busy, problem, remove } = useIssueEvidenceRemoval();

  async function confirmRemoval({ id, version }: IssueEvidence) {
    await remove(async () => mutation.mutateAsync({ evidenceId: id, version }));
    onClose();
  }

  return (
    <>
      {problem ? (
        <p role="alert" className="text-[13px] text-danger">
          {problem}
        </p>
      ) : null}
      <ConfirmDialog
        open={selection?.open === true && canEdit}
        busy={busy}
        question="Remove evidence?"
        description={
          <>
            “{selection?.entry.title}” and its screenshots will be permanently
            removed.
          </>
        }
        cancel="Cancel"
        confirm="Remove evidence"
        onCancel={onClose}
        onConfirm={(event) => {
          event.preventDefault();

          if (selection !== null) void confirmRemoval(selection.entry);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();

          const button = selection?.opener;

          (button?.isConnected === true ? button : fallback.current)?.focus();
        }}
      />
    </>
  );
}
