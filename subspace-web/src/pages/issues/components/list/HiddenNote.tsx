import { Button } from "@/components/ui/button.tsx";

export interface HiddenNoteProps {
  readonly count: number;
  readonly onShow: () => void;
}

/** Says how many matching sub-issues the list leaves out, with a way to show them. */
export function HiddenNote({ count, onShow }: HiddenNoteProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line px-4 py-2 text-[13px] text-muted-foreground">
      <output>
        {count === 1
          ? "1 matching sub-issue is hidden"
          : `${String(count)} matching sub-issues are hidden`}
      </output>
      <Button variant="ghost" size="xs" onClick={onShow}>
        Show sub-issues
      </Button>
    </div>
  );
}
