import { cn } from "cn";

import { attentionLabel } from "./coverage.ts";
import { requestCount } from "./requests.ts";

import type { Coverage } from "./coverage.ts";

export interface StatusAttentionProps {
  readonly coverage: Coverage;
  readonly requests: number;
  /** False when the last refresh failed. */
  readonly read: boolean;
}

/** Whether the status can be relied on, and how much it asks. */
export function StatusAttention({
  coverage,
  requests,
  read,
}: StatusAttentionProps) {
  const label = attentionLabel(coverage, requests);

  return (
    <>
      {label === null ? null : (
        <p
          className={cn(
            "font-medium",
            coverage === "current" ? "text-success" : "text-muted-foreground",
          )}
        >
          {label}
        </p>
      )}
      {read ? null : (
        <p className="text-muted-foreground">
          Subspace could not refresh this status. It keeps the last one for up
          to 10 minutes and tries again every 15 seconds.
        </p>
      )}
      {requests > 1 ? (
        <p className="text-muted-foreground">{requestCount(requests)}</p>
      ) : null}
    </>
  );
}
