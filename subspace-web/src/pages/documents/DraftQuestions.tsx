import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";

import type { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";

interface DraftQuestionsProps {
  readonly guard: ReturnType<typeof useDiscardGuard>;
  /** What the person asked to do with the saved draft, if anything. */
  readonly action: "discard" | "rebase" | undefined;
  /** Keeps that question back: the draft is hidden or no longer takes changes. */
  readonly withheld: boolean;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/** What the draft editor asks before text is lost: on leaving, discarding and rebasing. */
export function DraftQuestions({
  guard,
  action,
  withheld,
  busy,
  onCancel,
  onConfirm,
}: DraftQuestionsProps) {
  const rebase = action === "rebase";

  return (
    <>
      <ConfirmDialog
        open={guard.asking}
        question="Leave the editor?"
        description="You will lose unsaved changes. Any saved private draft remains available."
        cancel="Keep editing"
        confirm="Leave"
        onCancel={guard.handleKeep}
        onConfirm={(event) => {
          event.preventDefault();
          guard.handleDiscard();
        }}
      />
      <ConfirmDialog
        open={action !== undefined && !withheld}
        question={rebase ? "Keep this tab’s edits?" : "Discard this draft?"}
        description={
          rebase
            ? "This deletes the saved draft and starts a draft from this tab on the latest revision."
            : "This deletes your private draft and unsaved changes. Published revisions stay unchanged."
        }
        cancel="Cancel"
        confirm={rebase ? "Keep my edits" : "Discard"}
        busy={busy}
        onCancel={onCancel}
        onConfirm={onConfirm}
      />
    </>
  );
}
