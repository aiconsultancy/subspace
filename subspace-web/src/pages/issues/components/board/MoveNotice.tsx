import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { MoveNotice as Notice } from "@/pages/issues/use-board-moves.ts";

export interface MoveNoticeProps {
  readonly notice: Notice;
  readonly onDismiss: () => void;
}

/** Why a card went back: someone changed the issue first, or the API refused the move. */
export function MoveNotice({ notice, onDismiss }: MoveNoticeProps) {
  return (
    <Callout tone={notice.tone} title="Not moved">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1">{notice.text}</span>
        <Button variant="ghost" size="xs" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </Callout>
  );
}
