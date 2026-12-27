import { ActivityPanel } from "@/pages/issues/components/conversation/ActivityPanel.tsx";

import { DescriptionPanel } from "./DescriptionPanel.tsx";
import { IssueHeading } from "./IssueHeading.tsx";
import { IssueEvidenceAndAttachments } from "./IssueEvidenceAndAttachments.tsx";
import { RelationsPanel } from "./RelationsPanel.tsx";
import { StateStepper } from "./StateStepper.tsx";
import { SubIssuesPanel } from "./SubIssuesPanel.tsx";
import { TodosPanel } from "./TodosPanel.tsx";

import type { IssueEvidenceState } from "./use-issue-evidence-state.ts";
import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";

export interface IssueMainProps {
  readonly issue: IssueDetail;
  readonly issueKey: string;
  readonly states: readonly WorkflowState[] | undefined;
  readonly canEdit: boolean;
  readonly userId: string;
  readonly evidence: IssueEvidenceState;
  readonly onAddDescription: () => void;
}

/** The main column: title, state, description, the issue's parts and its activity. */
export function IssueMain({
  issue,
  issueKey,
  states,
  canEdit,
  userId,
  evidence,
  onAddDescription,
}: IssueMainProps) {
  const { summary, description } = issue;
  const described = `${summary ?? ""}${description ?? ""}`.trim() !== "";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <IssueHeading issue={issue} />
      <div className="flex flex-col gap-1.5">
        <StateStepper states={states} current={issue.state} />
        <p className="text-xs text-muted-foreground">
          {issue.type === "tracker"
            ? "A tracker’s state follows its sub-issues."
            : " "}
        </p>
      </div>
      <DescriptionPanel issue={issue} described={described} />
      <SubIssuesPanel issue={issue} canEdit={canEdit} />
      <RelationsPanel issue={issue} />
      <TodosPanel issue={issue} issueKey={issueKey} canEdit={canEdit} />
      <IssueEvidenceAndAttachments
        key={issue.id}
        issue={issue}
        canEdit={canEdit}
        evidence={evidence}
        onAddDescription={canEdit && !described ? onAddDescription : undefined}
      />
      <ActivityPanel
        issue={issue}
        states={states}
        canDiscuss={canEdit}
        userId={userId}
      />
    </div>
  );
}
