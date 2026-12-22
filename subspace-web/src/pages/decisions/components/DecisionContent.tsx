import { AnswerChanges } from "./AnswerChanges.tsx";
import { AnswerSection } from "./AnswerSection.tsx";
import { DecisionBody } from "./DecisionBody.tsx";
import { DecisionNotices } from "./DecisionNotices.tsx";
import { DecisionDiscussion } from "./discussion/DecisionDiscussion.tsx";
import { DecisionTitle } from "./DecisionTitle.tsx";
import { HistorySection } from "./HistorySection.tsx";
import { OutcomeSection } from "./OutcomeSection.tsx";
import { PropertiesAside } from "./PropertiesAside.tsx";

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
      <DecisionNotices
        decision={decision}
        viewOnly={page.viewOnly}
        projectName={projectName}
      />
      <div className="grid grid-cols-1 items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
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
          <AnswerChanges changes={decision.answerChanges} />
          <DecisionBody decision={decision} />
          <DecisionDiscussion key={decision.id} decision={decision} />
          <HistorySection
            revisions={page.revisions.data}
            failed={page.revisions.isError}
          />
        </div>
        <PropertiesAside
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
      </div>
    </>
  );
}
