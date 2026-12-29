import { panelClass } from "@/components/patterns/classes.ts";
import { useEffect, useRef } from "react";

import {
  optionById,
  revisionNotesOf,
  textOf,
} from "@/pages/decisions/answering.ts";
import { DateText } from "@/components/patterns/DateText.tsx";
import { RefText } from "@/components/content";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";

import { OutcomeDetail } from "./OutcomeDetail.tsx";

import type {
  DecisionDetail,
  DecisionRevision,
} from "@/integrations/decisions/types.ts";

export interface OutcomeSectionProps {
  readonly decision: DecisionDetail;
  readonly revisions: readonly DecisionRevision[] | undefined;
  /** The person's own outcome, just after answering here. */
  readonly ownHeading: string | null;
  /** Take focus when shown (after answering, or answered meanwhile). */
  readonly focus: boolean;
}

const chatPlaces = { ircMessage: "IRC", slackMessage: "Slack" } as const;

/** The status's own time and person, where the API sends them. */
function statusStamp(decision: DecisionDetail) {
  switch (decision.status) {
    case "withdrawn": {
      return { at: decision.withdrawnAt, by: decision.withdrawnByUserId };
    }

    case "rejected": {
      return { at: decision.rejectedAt, by: decision.rejectedByUserId };
    }

    default: {
      return { at: decision.acceptedAt, by: decision.acceptedByUserId };
    }
  }
}

/** When and by whom the decision reached its status, as far as is known. */
function answeredBy(
  decision: DecisionDetail,
  revisions: readonly DecisionRevision[] | undefined,
) {
  const latest = revisions?.findLast(
    (revision) =>
      revision.changedFields.includes("status") ||
      revision.changedFields.includes("answerChange"),
  );

  const stamp = statusStamp(decision);

  // A revision can be saved by someone other than the recorded answerer.
  // Only fall back to its author when there is no recorded user ID.
  const person = stamp.by
    ? [
        decision.answerChanges[0]?.changedBy,
        decision.madeBy,
        decision.recordedBy,
        latest?.savedBy,
      ].find((candidate) => candidate?.userId === stamp.by)
    : latest?.savedBy;

  return {
    who: person?.displayName ?? null,
    at: stamp.at ?? latest?.savedAt ?? null,
  };
}

/** "Outcome": the status, answer, who and when, and the notes. */
export function OutcomeSection({
  decision,
  revisions,
  ownHeading,
  focus,
}: OutcomeSectionProps) {
  const heading = useRef<HTMLHeadingElement>(null);
  const option = optionById(decision, decision.selectedOptionId ?? null);
  const { who, at } = answeredBy(decision, revisions);
  const changes = revisionNotesOf(decision);
  const reason = textOf(decision.withdrawalReason);
  const custom = textOf(decision.customAnswer);
  const comment = textOf(decision.answerNotes);
  const chat = decision.chatAnswerSource ?? null;

  useEffect(() => {
    if (focus) heading.current?.focus();
  }, [focus]);

  return (
    <section aria-labelledby="decision-outcome-h" className={panelClass}>
      <h3
        ref={heading}
        id="decision-outcome-h"
        tabIndex={-1}
        className="mb-3 rounded-sm text-heading font-semibold text-strong outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
      >
        {ownHeading ?? "Outcome"}
      </h3>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <StatusLozenge kind="decision" value={decision.status} />
        {option && ownHeading === null ? (
          <strong className="font-semibold text-strong">
            <RefText text={option.label} />
          </strong>
        ) : null}
        {who === null ? null : <span>{`by ${who}`}</span>}
        {at === null ? null : (
          <span>
            on <DateText value={at} format="datetime" />
          </span>
        )}
      </p>
      {chat === null ? null : (
        <p className="mt-2 text-[13px] text-muted-foreground">
          {`Answered in ${chatPlaces[chat.kind]}: ${chat.reference}`}
        </p>
      )}
      {custom === null ? null : (
        <OutcomeDetail heading="Custom answer" text={custom} />
      )}
      {changes === null ? null : (
        <OutcomeDetail heading="What should change" text={changes} />
      )}
      {reason === null ? null : (
        <OutcomeDetail heading="Reason for withdrawal" text={reason} />
      )}
      {comment === null ? null : (
        <OutcomeDetail heading="Comment" text={comment} />
      )}
    </section>
  );
}
