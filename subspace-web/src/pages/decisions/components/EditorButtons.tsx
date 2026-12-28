import { Button } from "@/components/ui/button.tsx";

export interface EditorButtonsProps {
  readonly save: string;
  /** The change is being saved: too late to cancel it. */
  readonly saving: boolean;
  /** What the change needs still loads: it can be cancelled, but not saved. */
  readonly loading?: boolean;
  readonly onCancel: () => void;
}

/** An editor's save and Cancel; the narrow aside wraps them one per line. */
export function EditorButtons({
  save,
  saving,
  loading = false,
  onCancel,
}: EditorButtonsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" size="sm" disabled={saving || loading}>
        {save}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={saving}
        onClick={onCancel}
      >
        Cancel
      </Button>
    </div>
  );
}
