import { Button } from "@/components/ui/button.tsx";

import type { ReactNode } from "react";

export interface ListNoticeProps {
  readonly children: ReactNode;
  /** What its button says, and does. */
  readonly action: string;
  readonly onAction: () => void;
}

/** Something to know about the messages, above them. */
export function ListNotice({ children, action, onAction }: ListNoticeProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 border-b border-line px-5 py-2 text-[13px] wrap-anywhere text-muted-foreground">
      <p className="min-w-0">{children}</p>
      <Button
        variant="outline"
        size="xs"
        className="max-md:h-11"
        onClick={onAction}
      >
        {action}
      </Button>
    </div>
  );
}
