import { Icon } from "@/components/patterns/Icon.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  canRetry,
  problemMessage,
  showsReference,
} from "@/lib/api/messages.ts";

import type { ApiError } from "@/lib/api/errors.ts";

export interface UpdatesLoadFailedProps {
  readonly error: ApiError;
  readonly onRetry: () => void;
}

/** The first page of daily updates failed: what happened, and "Try again" when it may help. */
export function UpdatesLoadFailed({ error, onRetry }: UpdatesLoadFailedProps) {
  return (
    <div role="alert" className="flex items-start gap-2.5 px-4 pb-4 sm:px-6">
      <Icon name="alert" className="mt-0.5 shrink-0 text-danger" />
      <div className="flex min-w-0 flex-col gap-1">
        <p>
          <b className="font-semibold text-strong">The updates did not load.</b>{" "}
          {problemMessage(error, "updates")}
        </p>
        {showsReference(error) ? (
          <p className="text-xs text-muted-foreground">
            Reference: <code>{error.correlationId}</code>
          </p>
        ) : null}
        {canRetry(error) ? (
          <div className="mt-2">
            <Button size="sm" variant="outline" onClick={onRetry}>
              Try again
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
