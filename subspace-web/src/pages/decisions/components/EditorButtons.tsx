import { Button } from "@/components/ui/button.tsx";

export interface EditorButtonsProps {
  readonly save: string;
  readonly disabled: boolean;
  readonly onCancel: () => void;
}

/** An editor's save and Cancel; the narrow aside wraps them one per line. */
export function EditorButtons({
  save,
  disabled,
  onCancel,
}: EditorButtonsProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="submit" size="sm" disabled={disabled}>
        {save}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={disabled}
        onClick={onCancel}
      >
        Cancel
      </Button>
    </div>
  );
}
