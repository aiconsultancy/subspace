import { useState } from "react";

import { mayAnswer } from "@/pages/decisions/answering.ts";
import { panelClass } from "@/pages/decisions/field-styles.ts";
import { Callout } from "@/components/patterns/Callout.tsx";

import { AnswerForm } from "./AnswerForm.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { AnswerOutcome } from "@/pages/decisions/use-answer.ts";

export interface AnswerSectionProps {
  readonly decision: DecisionDetail;
  readonly reference: string;
  readonly lifecycle: boolean;
  readonly meId: string;
  readonly project: Project | undefined;
  readonly projectsLoaded: boolean;
  readonly viewOnly: boolean;
  readonly announce: (message: string) => void;
  readonly outcome: Omit<AnswerOutcome, "onWarning">;
}

/** Why the person sees no form: who is to answer, or what access it needs. */
function whyNoForm(
  decision: DecisionDetail,
  meId: string,
  viewOnly: boolean,
  project: Project | undefined,
) {
  const waitingFor = decision.requiredApprover ?? decision.assignee ?? null;

  if (waitingFor !== null && waitingFor.userId !== meId)
    return `Awaiting an answer from ${waitingFor.displayName}.`;

  if (viewOnly)
    return `You can read this decision. Answering it needs contributor access to ${project?.name ?? decision.projectKey}.`;

  return "You can’t answer this decision.";
}

/** "Your answer": the form, or why there is none, and any refusal. */
export function AnswerSection({
  decision,
  reference,
  lifecycle,
  meId,
  project,
  projectsLoaded,
  viewOnly,
  announce,
  outcome,
}: AnswerSectionProps) {
  const [warning, setWarning] = useState<string | null>(null);

  return (
    <section aria-labelledby="decision-answer-h" className={panelClass}>
      <h3
        id="decision-answer-h"
        className="mb-3 text-heading font-semibold text-strong"
      >
        Your answer
      </h3>
      {warning === null ? null : (
        <Callout tone="warning" role="note" className="mb-4">
          {warning}
        </Callout>
      )}
      {mayAnswer(decision) ? (
        <AnswerForm
          decision={decision}
          reference={reference}
          lifecycle={lifecycle}
          outcome={{
            ...outcome,
            onWarning: (message) => {
              setWarning(message);
              announce(message);
            },
          }}
        />
      ) : null}
      {!mayAnswer(decision) && projectsLoaded ? (
        <Callout tone="info" role="note">
          {whyNoForm(decision, meId, viewOnly, project)}
        </Callout>
      ) : null}
    </section>
  );
}
