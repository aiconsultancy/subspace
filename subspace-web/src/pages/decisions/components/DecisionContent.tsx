import { OutsideInitiative } from "@/pages/projects/OutsideInitiative.tsx";
import { RecordLayout } from "@/components/patterns/RecordLayout.tsx";

import { AnswerSection } from "./AnswerSection.tsx";
import { DecisionProperties } from "./DecisionProperties.tsx";
import { DecisionNotices } from "./DecisionNotices.tsx";
import { DecisionText } from "./DecisionText.tsx";
import { DecisionTitle } from "./DecisionTitle.tsx";
import { OutcomeSection } from "./OutcomeSection.tsx";

import type { DecisionPage } from "@/pages/decisions/use-decision-page.ts";

export interface DecisionContentProps {
  readonly page: DecisionPage;
  readonly decision: NonNullable<DecisionPage["record"]>;
  readonly reference: string;
  /** Just logged: say so. */
  readonly logged: boolean;
}

/** The loaded decision: notices, the main column and the properties aside. */
export function DecisionContent({
  page,
  decision: record,
  reference,
  logged,
}: DecisionContentProps) {
  // Older servers can omit the answer log. Keep the current contract below.
  const decision = Array.isArray(record.answerChanges)
    ? record
    : { ...record, answerChanges: [] };

  const projectName = page.project?.name ?? decision.project.name;

  return (
    <>
      <OutsideInitiative initiativeId={page.project?.initiativeId} />
      <DecisionNotices
        decision={decision}
        viewOnly={page.viewOnly}
        projectName={projectName}
      />
      <RecordLayout
        top={
          <div className="flex min-w-0 flex-col gap-4">
            <DecisionTitle decision={decision} logged={logged} />
            {decision.status === "proposed" ? null : (
              <OutcomeSection
                decision={decision}
                revisions={page.revisions.data}
                ownHeading={page.ownHeading}
                focus={page.focusOutcome}
              />
            )}
            <AnswerSection
              key={decision.status === "proposed" ? "proposal" : "outcome"}
              decision={decision}
              reference={reference}
              meId={page.identity.me.userId}
              project={page.project}
              projectsLoaded={page.projectsLoaded}
              viewOnly={page.viewOnly}
              announce={page.announce}
              outcome={{
                onAnswered: page.finish,
                reread: page.reread,
                onAnsweredMeanwhile: page.answeredMeanwhile,
                onGone: page.reload,
              }}
            />
          </div>
        }
        text={<DecisionText decision={decision} revisions={page.revisions} />}
        properties={
          <DecisionProperties
            decision={decision}
            reference={reference}
            projectName={projectName}
            announce={page.announce}
            reread={page.reread}
            reload={page.reload}
            onWithdrawn={(saved) => {
              page.finish(saved);
            }}
          />
        }
      />
    </>
  );
}
