import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { useRemoveIssueEvidence } from "@/integrations/issues/mutations.ts";

import { useIssueEvidenceRemoval } from "./use-issue-evidence-removal.ts";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

export interface EntryConfirmation {
  readonly entry: IssueEvidence;
  readonly opener: HTMLButtonElement;
  readonly neighbours: readonly (HTMLHeadingElement | undefined)[];
  readonly status: "open" | "dismissed" | "removed";
}

interface IssueEvidenceEntryRemovalProps {
  readonly issueKey: string;
  readonly selection: EntryConfirmation | null;
  readonly canEdit: boolean;
  readonly fallback: () => void;
  readonly onClose: (removed?: boolean) => void;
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
    const removed = await remove(async () =>
      mutation.mutateAsync({ evidenceId: id, version }),
    );

    onClose(removed);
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
        onCancel={onClose}
        onConfirm={(event) => {
          event.preventDefault();

          if (selection !== null) void confirmRemoval(selection.entry);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();

          const button = selection?.opener;

          if (
            selection?.status !== "removed" &&
            button?.isConnected === true &&
            !button.disabled
          ) {
            button.focus();

            return;
          }

          const neighbour = selection?.neighbours.find(
            (heading) => heading?.isConnected,
          );

          if (neighbour === undefined) fallback();
          else neighbour.focus();
        }}
      />
    </>
  );
}
