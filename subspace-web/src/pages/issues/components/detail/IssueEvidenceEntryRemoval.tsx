import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useRemoveIssueEvidence } from "@/integrations/issues/mutations.ts";

import {
  closeEvidenceRemoval,
  useEvidenceRemovalFocus,
  useIssueEvidenceRemoval,
} from "./use-issue-evidence-removal.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";
import type { Dispatch, SetStateAction } from "react";
import type { EvidenceRemovalConfirmation } from "./use-issue-evidence-removal.ts";

export interface EntryConfirmation extends EvidenceRemovalConfirmation {
  readonly entry: IssueEvidence;
  readonly neighbours: readonly (HTMLHeadingElement | undefined)[];
}

interface IssueEvidenceEntryRemovalProps {
  readonly issueKey: string;
  readonly selection: EntryConfirmation | null;
  readonly present: boolean;
  readonly canEdit: boolean;
  readonly fallback: () => void;
  readonly onSelectionChange: Dispatch<
    SetStateAction<EntryConfirmation | null>
  >;
}

/** Keeps the confirmation mounted when a successful write removes its entry. */
export function IssueEvidenceEntryRemoval({
  issueKey,
  selection,
  present,
  canEdit,
  fallback,
  onSelectionChange,
}: IssueEvidenceEntryRemovalProps) {
  const mutation = useRemoveIssueEvidence(issueKey);
  const { busy, problem, remove } = useIssueEvidenceRemoval();

  function focusAfterRemoval() {
    const neighbour = selection?.neighbours.find(
      (candidate) => candidate?.isConnected,
    );

    if (neighbour === undefined) fallback();
    else neighbour.focus();
  }

  const restoreFocus = useEvidenceRemovalFocus(
    selection,
    present,
    focusAfterRemoval,
  );

  function close(removed = false) {
    if (selection?.status !== "open") return;

    onSelectionChange((current) =>
      closeEvidenceRemoval(current, selection, removed),
    );
  }

  async function confirmRemoval({ id, version }: IssueEvidence) {
    const removed = await remove(async () =>
      mutation.mutateAsync({ evidenceId: id, version }),
    );

    close(removed);
  }

  return (
    <>
      {problem ? (
        <p role="alert" className="text-[13px] text-danger">
          {problem}
        </p>
      ) : null}
      <ConfirmDialog
        open={selection?.status === "open" && canEdit}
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
        onCancel={close}
        onConfirm={(event) => {
          event.preventDefault();

          if (selection !== null) void confirmRemoval(selection.entry);
        }}
        onCloseAutoFocus={restoreFocus}
      />
    </>
  );
}
