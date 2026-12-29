import { ActivityPanel } from "@/pages/issues/components/conversation/ActivityPanel.tsx";

import { DescriptionPanel } from "./DescriptionPanel.tsx";
import { IssueConnections } from "./IssueConnections.tsx";
import { IssueEvidenceAndAttachments } from "./IssueEvidenceAndAttachments.tsx";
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

/** Under the title: the description, the issue's parts and its activity. */
export function IssueMain({
  issue,
  issueKey,
  states,
  canEdit,
  userId,
  evidence,
  onAddDescription,
}: IssueMainProps) {
  const described = (issue.description ?? "").trim() !== "";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <DescriptionPanel issue={issue} described={described} />
      <IssueConnections issue={issue} canEdit={canEdit} />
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
