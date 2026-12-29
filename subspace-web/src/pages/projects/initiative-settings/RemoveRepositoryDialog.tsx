import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";

export interface Removal {
  readonly repository: string;
  readonly version: number;
}

interface RemoveRepositoryDialogProps {
  readonly removal: Removal;
  readonly version: number | undefined;
  readonly linked: boolean;
  readonly disabled: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/** Keep the original confirmation visible so a refresh explains why it is no longer valid. */
export function RemoveRepositoryDialog({
  removal,
  version,
  linked,
  disabled,
  onCancel,
  onConfirm,
}: RemoveRepositoryDialogProps) {
  const stale = removal.version !== version || linked;

  return (
    <ConfirmDialog
      open
      question="Remove repository?"
      description={
        stale
          ? "The catalogue or project links changed. Close and review the list."
          : `Remove ${removal.repository} from this initiative? Projects will no longer be able to link it.`
      }
      cancel="Cancel"
      confirm="Remove repository"
      busy={disabled || stale}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}
