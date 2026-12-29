import { RefText } from "@/components/content";
import { Callout } from "@/components/patterns/Callout.tsx";
import { DesignScreenshots } from "@/components/patterns/DesignScreenshots.tsx";

import { DecisionDate } from "@/pages/decisions/components/DecisionDate.tsx";
import { designIssueId } from "@/pages/decisions/lifecycle.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

export interface DecisionTitleProps {
  readonly decision: DecisionDetail;
  /** Just logged: say so. */
  readonly logged: boolean;
}

/** The title, its sub line, and the "Decision logged." flash. */
export function DecisionTitle({ decision, logged }: DecisionTitleProps) {
  const design = decision.choices?.designApproval;
  const issueId = designIssueId(decision);
  const proposed = decision.status === "proposed";

  return (
    <>
      <div>
        <h2 className="text-[26px] leading-tight font-semibold wrap-break-word text-strong">
          <RefText text={decision.title} />
        </h2>
        <p className="mt-1 text-[13px] text-muted-foreground">
          {decision.identifier}
          <span aria-hidden="true" className="mx-1.5">
            ·
          </span>
          {proposed ? "Proposed " : "Decided "}
          <DecisionDate decision={decision} />
        </p>
      </div>
      {logged ? (
        <output className="block">
          <Callout tone="info">Decision logged.</Callout>
        </output>
      ) : null}
      {issueId ? (
        <DesignScreenshots
          key={issueId}
          issueId={issueId}
          mode="decision"
          approval={design ? { target: design, pending: proposed } : undefined}
        />
      ) : null}
    </>
  );
}
