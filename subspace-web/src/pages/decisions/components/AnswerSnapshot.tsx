import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";
import { textOf } from "@/pages/decisions/answering.ts";

import { OutcomeDetail } from "./OutcomeDetail.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

/** Use only the saved values. A current option may have changed or be hidden. */
export function AnswerSnapshot({
  label,
  answer,
}: {
  readonly label: string;
  readonly answer: DecisionDetail["answerChanges"][number]["from"];
}) {
  const option = textOf(answer.optionLabel);
  const custom = textOf(answer.customAnswer);
  const comment = textOf(answer.answerNotes);

  return (
    <div className="space-y-1">
      <dt className="font-semibold text-strong">{label}</dt>
      <dd className="space-y-1 whitespace-pre-wrap">
        <StatusLozenge kind="decision" value={answer.status} />
        {option === null ? null : <p>{option}</p>}
        {custom === null ? null : (
          <OutcomeDetail compact heading="Custom answer" text={custom} />
        )}
        {comment === null ? null : (
          <OutcomeDetail compact heading="Comment" text={comment} />
        )}
      </dd>
    </div>
  );
}
