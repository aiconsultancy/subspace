import { panelClass } from "@/components/patterns/classes.ts";
import { useEffect, useRef, useState } from "react";

import {
  approvalOf,
  mayAnswer,
  mayRevise,
} from "@/pages/decisions/answering.ts";
import { Callout } from "@/components/patterns/Callout.tsx";

import { Button } from "@/components/ui/button.tsx";
import { AnswerForm } from "./AnswerForm.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type { AnswerOutcome } from "@/pages/decisions/use-answer.ts";

export interface AnswerSectionProps {
  readonly decision: DecisionDetail;
  readonly reference: string;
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

  if (
    decision.requiredApprovers?.length &&
    !decision.requiredApprovers.some((person) => person.userId === meId)
  )
    return decision.approvalProgress?.mode === "all"
      ? "All named reviewers must approve this revision."
      : "Any one of the named reviewers can approve this revision.";

  if (
    !decision.requiredApprovers?.length &&
    waitingFor !== null &&
    waitingFor.userId !== meId
  )
    return `Awaiting an answer from ${waitingFor.displayName}.`;

  if (viewOnly)
    return `You can read this decision. Answering it needs contributor access to ${project?.name ?? decision.projectKey}.`;

  return "You can’t answer this decision.";
}

/** "Your answer": the form, or why there is none, and any refusal. */
export function AnswerSection({
  decision,
  reference,
  meId,
  project,
  projectsLoaded,
  viewOnly,
  announce,
  outcome,
}: AnswerSectionProps) {
  const [warning, setWarning] = useState<string | null>(null);

  const [editing, setEditing] = useState<"change" | "reopen" | null>(null);
  const change = useRef<HTMLButtonElement>(null);
  const reopen = useRef<HTMLButtonElement>(null);
  const cancelled = useRef<"change" | "reopen" | null>(null);
  const proposed = decision.status === "proposed";

  useEffect(() => {
    if (editing === null && cancelled.current) {
      const trigger = cancelled.current === "change" ? change : reopen;
      trigger.current?.focus();
      cancelled.current = null;
    }
  }, [editing]);

  if (!proposed && (!mayRevise(decision) || viewOnly)) return null;

  if (!proposed && editing === null)
    return (
      <div className="flex flex-wrap gap-2">
        {approvalOf(decision) === null ? (
          <Button
            type="button"
            size="sm"
            ref={change}
            onClick={() => {
              setEditing("change");
            }}
          >
            Change answer
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          ref={reopen}
          onClick={() => {
            setEditing("reopen");
          }}
        >
          Reopen decision
        </Button>
      </div>
    );

  return (
    <section aria-labelledby="decision-answer-h" className={panelClass}>
      <h3
        id="decision-answer-h"
        className="mb-3 text-heading font-semibold text-strong"
      >
        {editing === null
          ? "Your answer"
          : { change: "Change answer", reopen: "Reopen decision" }[editing]}
      </h3>
      {warning === null ? null : (
        <Callout tone="warning" role="note" className="mb-4">
          {warning}
        </Callout>
      )}
      {editing === "reopen" ? (
        <p className="mb-3">
          The current answer will move to the history. A new answer will be
          required.
        </p>
      ) : null}
      {editing !== null || mayAnswer(decision) ? (
        <AnswerForm
          decision={decision}
          mode={editing ?? "new"}
          onCancel={() => {
            setWarning(null);
            cancelled.current = editing;
            setEditing(null);
          }}
          reference={reference}
          outcome={{
            ...outcome,
            onAnswered: (saved) => {
              setEditing(null);
              setWarning(null);
              outcome.onAnswered(saved);

              if (editing === "reopen") announce("Decision reopened.");
            },
            onWarning: (message) => {
              setWarning(message);
              announce(message);
            },
          }}
        />
      ) : null}
      {proposed && !mayAnswer(decision) && projectsLoaded ? (
        <Callout tone="info" role="note">
          {whyNoForm(decision, meId, viewOnly, project)}
        </Callout>
      ) : null}
    </section>
  );
}
