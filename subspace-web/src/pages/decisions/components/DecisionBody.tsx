import { panelClass } from "@/components/patterns/classes.ts";
import { textOf } from "@/pages/decisions/answering.ts";
import { Markdown } from "@/components/content";

import { AnswerChanges } from "./AnswerChanges.tsx";

import type { DecisionDetail } from "@/integrations/decisions/types.ts";

const extras = [
  ["why", "Why"],
  ["context", "Context"],
  ["alternatives", "Alternatives considered"],
  ["implications", "Implications"],
] as const;

/** "Decision": what was decided, then why, context, alternatives and implications. */
export function DecisionBody({
  decision,
}: {
  readonly decision: DecisionDetail;
}) {
  return (
    <>
      <AnswerChanges changes={decision.answerChanges} />
      <section aria-labelledby="decision-body-h" className={panelClass}>
        <h3
          id="decision-body-h"
          className="mb-3 text-heading font-semibold text-strong"
        >
          Decision
        </h3>
        <Markdown source={decision.decision} />
        {extras.map(([key, heading]) => {
          const text = textOf(decision[key]);

          return text === null ? null : (
            <div key={key}>
              <h4 className="mt-5 mb-1.5 text-[13px] font-semibold text-strong">
                {heading}
              </h4>
              <Markdown source={text} />
            </div>
          );
        })}
      </section>
    </>
  );
}
