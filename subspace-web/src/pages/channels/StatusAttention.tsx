import { cn } from "cn";

import { attentionLabel } from "./coverage.ts";
import { requestCount } from "./requests.ts";

import type { Coverage } from "./coverage.ts";

export interface StatusAttentionProps {
  readonly coverage: Coverage;
  readonly requests: number;
}

/** Whether the status can be relied on, and how much it asks. */
export function StatusAttention({ coverage, requests }: StatusAttentionProps) {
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
      {requests > 1 ? (
        <p className="text-muted-foreground">{requestCount(requests)}</p>
      ) : null}
    </>
  );
}
