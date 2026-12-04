import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

import { SupersededCallout } from "./SupersededCallout.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

export interface DecisionNoticesProps {
  readonly decision: DecisionDetail;
  readonly viewOnly: boolean;
  readonly projectName: string;
}

/** Above the page: the read-only notice and the superseded callout. */
export function DecisionNotices({
  decision,
  viewOnly,
  projectName,
}: DecisionNoticesProps) {
  return (
    <>
      {viewOnly ? <ReadOnlyNotice initiative={projectName} /> : null}
      {decision.supersededBy ? (
        <SupersededCallout successor={decision.supersededBy} />
      ) : null}
    </>
  );
}
