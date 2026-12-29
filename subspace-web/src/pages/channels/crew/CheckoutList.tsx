import { useLayoutEffect, useRef } from "react";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import type {
  CrewCheckout,
  CrewCheckouts,
} from "@/integrations/fleets/types.ts";

/** Offers a separate entry for each project a member is working in. */
export function CheckoutList({
  data,
  error,
  onRetry,
  onSelect,
  returnFocus,
}: {
  readonly data: CrewCheckouts | undefined;
  readonly returnFocus: string | null;
  readonly error: Error | null;
  readonly onRetry: () => void;
  readonly onSelect: (item: CrewCheckout) => void;
}) {
  const selected = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (returnFocus !== null) selected.current?.focus();
  }, [returnFocus]);

  if (data === undefined)
    return error === null ? (
      <output className="text-sm text-muted-foreground">
        Loading checkouts…
      </output>
    ) : (
      <ProblemState
        error={toApiError(error)}
        what="crew checkouts"
        level={3}
        onRetry={onRetry}
      />
    );

  return (
    <div className="space-y-3">
      {data.partial ? (
        <p className="text-sm text-muted-foreground">
          Some crew checkouts are unavailable.
        </p>
      ) : null}
      {data.items.length === 0 ? (
        <p className="text-muted-foreground">No readable crew checkouts.</p>
      ) : (
        <ul className="divide-y divide-line rounded-md border border-line">
          {data.items.map((item) => (
            <li
              key={JSON.stringify([item.member, item.project])}
              className="flex items-center justify-between gap-3 p-3"
            >
              <div className="min-w-0 wrap-anywhere">
                <p className="font-medium text-strong">{item.name}</p>
                <p className="text-sm text-muted-foreground">
                  {item.project ?? "Default checkout"} ·{" "}
                  {item.branch ?? "Detached HEAD"}
                </p>
              </div>
              <Button
                ref={
                  returnFocus === JSON.stringify([item.member, item.project])
                    ? selected
                    : undefined
                }
                type="button"
                size="sm"
                variant="outline"
                aria-label={`View diff for ${item.name}, ${item.project ?? "default checkout"}`}
                onClick={() => {
                  onSelect(item);
                }}
              >
                View diff
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
