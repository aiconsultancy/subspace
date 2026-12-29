import { Button } from "@/components/ui/button.tsx";

import { StatusNotice } from "./StatusNotice.tsx";
import { grantSummary } from "./fleet-access.ts";

import type { GrantDraft } from "./fleet-access.ts";

interface FleetGrantReviewProps {
  readonly current: GrantDraft;
  readonly draft: GrantDraft;
  readonly stale: boolean;
  readonly allowed: boolean;
  readonly onReview: (keep: boolean) => void;
}

/** Reviewing the refreshed grant never writes it. Saving still takes a separate action. */
export function FleetGrantReview({
  current,
  draft,
  stale,
  allowed,
  onReview,
}: FleetGrantReviewProps) {
  let text =
    "Fleet grants changed. Compare the current grant with your draft before saving.";

  if (stale) text = "Fleet grants changed. Refresh to see the current grant.";
  else if (draft.role === null)
    text =
      "Fleet grants changed. Discard this removal and check the current grant before trying again.";
  else if (!allowed)
    text =
      "This change is no longer available. Discard your draft to continue.";

  return (
    <div className="space-y-2 rounded-lg border border-line p-3 text-sm">
      <StatusNotice notice={{ tone: "warning", text }} />
      {stale ? null : (
        <p>
          <strong>Current grant</strong> · {grantSummary(current)}
        </p>
      )}
      <p>
        <strong>Your draft</strong> ·{" "}
        {draft.role === null ? "Remove grant" : grantSummary(draft)}
      </p>
      <div className="flex flex-wrap gap-2">
        {draft.role === null ? null : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={stale || !allowed}
            onClick={() => {
              onReview(true);
            }}
          >
            Keep draft
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            onReview(false);
          }}
        >
          Discard draft
        </Button>
      </div>
    </div>
  );
}
