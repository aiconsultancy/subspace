import { Callout } from "@/components/patterns/Callout.tsx";
import { RefText } from "@/components/content";

import { DecisionLink } from "./DecisionLink.tsx";

import type { RelatedDecision } from "@/integrations/decisions/types.ts";

/** Says which decision replaced this one. */
export function SupersededCallout({
  successor,
}: {
  readonly successor: RelatedDecision;
}) {
  return (
    <Callout tone="warning" role="note" className="mb-4">
      <strong className="font-semibold">This decision was superseded.</strong>{" "}
      <DecisionLink identifier={successor.identifier} inText />
      {" replaces it: "}
      <RefText text={successor.title} />
    </Callout>
  );
}
