import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import type { MoveNotice as Notice } from "@/pages/issues/use-board-moves.ts";

export interface MoveNoticeProps {
  readonly notice: Notice;
  readonly onDismiss: () => void;
}

/** Why a card went back, or that its move was saved without an answer. */
export function MoveNotice({ notice, onDismiss }: MoveNoticeProps) {
  return (
    <Callout tone={notice.tone} title={notice.title}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="min-w-0 flex-1">{notice.text}</span>
        <Button variant="ghost" size="xs" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    </Callout>
  );
}
