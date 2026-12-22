import { DateText } from "@/components/patterns/DateText.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { StatusLozenge } from "@/components/patterns/StatusLozenge.tsx";
import { textOf } from "@/pages/decisions/answering.ts";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

type Change = DecisionDetail["answerChanges"][number];

/** Use only the saved values. A current option may have changed or be hidden. */
function snapshot(label: string, answer: Change["from"]) {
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
          <p>
            <span className="block text-xs text-muted-foreground">
              Custom answer
            </span>
            {custom}
          </p>
        )}
        {comment === null ? null : (
          <p>
            <span className="block text-xs text-muted-foreground">Comment</span>
            {comment}
          </p>
        )}
      </dd>
    </div>
  );
}

/** Answer changes arrive newest first, including on reopened proposals. */
export function AnswerChanges({
  changes,
}: {
  readonly changes: readonly Change[] | undefined;
}) {
  if (!changes || changes.length === 0) return null;

  return (
    <Panel title="Answer changes">
      <ol className="divide-y divide-line text-[13px] wrap-anywhere">
        {changes.map((change) => (
          <li key={change.id} className="space-y-3 py-4 first:pt-0 last:pb-0">
            <p className="flex flex-wrap items-baseline gap-x-2">
              <strong className="font-semibold text-strong">
                {change.changedBy.displayName}
              </strong>
              <span className="text-muted-foreground">
                <DateText value={change.changedAt} format="datetime" />
              </span>
            </p>
            <dl className="grid gap-3 sm:grid-cols-2">
              {snapshot("Before", change.from)}
              {snapshot("After", change.to)}
            </dl>
            <p className="whitespace-pre-wrap">
              <strong className="block font-semibold text-strong">
                Reason
              </strong>
              {change.reason}
            </p>
          </li>
        ))}
      </ol>
    </Panel>
  );
}
