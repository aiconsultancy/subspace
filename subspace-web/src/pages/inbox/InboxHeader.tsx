import { useRef, useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { Button } from "@/components/ui/button.tsx";

interface InboxHeaderProps {
  readonly count: number | null;
  readonly disabled: boolean;
  readonly denied: boolean;
  readonly scope: string;
  readonly uncertain: boolean;
  readonly filtered: boolean;
  readonly onMark: () => void;
}

const confirmAbove = 50;

export function InboxHeader({
  count,
  disabled,
  denied,
  scope,
  uncertain,
  filtered,
  onMark,
}: InboxHeaderProps) {
  const trigger = useRef<HTMLButtonElement>(null);

  const [pending, setPending] = useState<{
    scope: string;
    count: number;
  } | null>(null);

  const inactive = disabled || count === null || count === 0;

  const coverage = filtered
    ? "This includes every unread notification matching your filters, even on other pages."
    : "This includes every unread notification in your inbox, even on other pages.";

  // Discard consent when a live update or navigation changes what would be marked.
  if (pending && (pending.count !== count || pending.scope !== scope))
    setPending(null);

  return (
    <PageHeader
      title="Inbox"
      width="wide"
      actions={
        denied ? null : (
          <>
            <Button
              ref={trigger}
              type="button"
              variant="outline"
              size="sm"
              disabled={count === null}
              aria-disabled={inactive}
              className="aria-disabled:opacity-50"
              onClick={() => {
                if (inactive) return;

                if (uncertain || count > confirmAbove)
                  setPending({ scope, count });
                else onMark();
              }}
            >
              {filtered ? "Mark matching as read" : "Mark all as read"}
              {count === null ? null : ` (${count})`}
            </Button>
            {pending ? (
              <ConfirmDialog
                open
                question={
                  uncertain
                    ? "Mark notifications as read?"
                    : `Mark ${pending.count} notifications as read?`
                }
                description={
                  uncertain
                    ? `The last count was ${pending.count}. This marks all matching unread notifications, even if the total has changed.`
                    : coverage
                }
                cancel="Cancel"
                confirm="Mark as read"
                busy={disabled}
                onCancel={() => {
                  setPending(null);
                }}
                onConfirm={() => {
                  setPending(null);
                  onMark();
                }}
                onCloseAutoFocus={(event) => {
                  event.preventDefault();
                  trigger.current?.focus();
                }}
              />
            ) : null}
          </>
        )
      }
    />
  );
}
