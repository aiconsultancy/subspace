import { AnswerChanges } from "./AnswerChanges.tsx";
import { DecisionBody } from "./DecisionBody.tsx";
import { DecisionDiscussion } from "./discussion/DecisionDiscussion.tsx";
import { HistorySection } from "./HistorySection.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { DecisionPage } from "@/pages/decisions/use-decision-page.ts";

export interface DecisionTextProps {
  readonly decision: DecisionDetail;
  readonly revisions: DecisionPage["revisions"];
}

/** Under the answer: what changed, the decision's text, its discussion and its history. */
export function DecisionText({ decision, revisions }: DecisionTextProps) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <AnswerChanges changes={decision.answerChanges} />
      <DecisionBody decision={decision} />
      <DecisionDiscussion key={decision.id} decision={decision} />
      <HistorySection revisions={revisions.data} failed={revisions.isError} />
    </div>
  );
}
