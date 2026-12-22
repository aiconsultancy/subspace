import { DateText } from "@/components/patterns/DateText.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";

import { AnswerSnapshot } from "./AnswerSnapshot.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

type Change = DecisionDetail["answerChanges"][number];

/** Answer changes arrive newest first, including on reopened proposals. */
export function AnswerChanges({
  changes,
}: {
  readonly changes: readonly Change[];
}) {
  if (changes.length === 0) return null;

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
              <AnswerSnapshot label="Before" answer={change.from} />
              <AnswerSnapshot label="After" answer={change.to} />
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
