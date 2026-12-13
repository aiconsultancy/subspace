import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

interface EvidenceFilterChipProps {
  readonly hasEvidence: boolean;
  readonly onRemove: () => void;
}

/** Shows the Issues route's evidence filter and lets the reader clear it. */
export function EvidenceFilterChip({
  hasEvidence,
  onRemove,
}: EvidenceFilterChipProps) {
  const label = hasEvidence ? "Has evidence" : "No evidence";

  return (
    <Button
      variant="outline"
      size="sm"
      className="rounded-full"
      aria-label={`Remove ${label} filter`}
      onClick={onRemove}
    >
      {label}
      <Icon name="close" size={14} />
    </Button>
  );
}
