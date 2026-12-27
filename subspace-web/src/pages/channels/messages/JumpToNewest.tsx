import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";

export interface JumpToNewestProps {
  /** How many messages came since the reader left the newest one. */
  readonly count: number;
  readonly onJump: () => void;
}

/** The way back for a reader who has scrolled up. */
export function JumpToNewest({ count, onJump }: JumpToNewestProps) {
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={onJump}
      className="absolute bottom-3 left-1/2 max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-full bg-popover shadow-md dark:bg-popover max-md:h-11"
    >
      <Icon name="chevronDown" />
      {count === 0 ? "Jump to newest" : `Jump to newest · ${count} new`}
    </Button>
  );
}
