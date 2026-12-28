import { useState } from "react";

import { RecordLayout } from "@/components/patterns/RecordLayout.tsx";
import { PropertiesPanel } from "@/pages/issues/components/properties/PropertiesPanel.tsx";

import { IssueHeading } from "./IssueHeading.tsx";
import { IssueMain } from "./IssueMain.tsx";
import { IssueNotices } from "./IssueNotices.tsx";
import { useIssueEvidenceState } from "./use-issue-evidence-state.ts";

import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface IssueDetailViewProps {
  readonly issue: IssueDetail;
  readonly issueKey: string;
  readonly project: Project | undefined;
  readonly canEdit: boolean;
  readonly viewer: boolean;
  readonly states: readonly WorkflowState[] | undefined;
  readonly userId: string;
  readonly onPropertyDirtyChange: (dirty: boolean) => void;
  readonly onAddDescription: () => void;
}

/** The loaded issue: notices, the title, the main column and the Properties panel. */
export function IssueDetailView({
  issue,
  issueKey,
  project,
  canEdit,
  viewer,
  states,
  userId,
  onPropertyDirtyChange,
  onAddDescription,
}: IssueDetailViewProps) {
  const [notice, setNotice] = useState<string | null>(null);
  const [version, setVersion] = useState(issue.version);
  const evidence = useIssueEvidenceState(issue.id);

  // A saved change (or someone else's) brings a new version: the notice about
  // a failed follow no longer applies.
  if (version !== issue.version) {
    setVersion(issue.version);
    setNotice(null);
  }

  return (
    <div className="flex flex-col gap-4">
      <IssueNotices
        issue={issue}
        project={project}
        viewer={viewer}
        notice={notice}
      />
      <RecordLayout
        top={<IssueHeading issue={issue} states={states} />}
        text={
          <IssueMain
            issueKey={issueKey}
            issue={issue}
            states={states}
            canEdit={canEdit}
            userId={userId}
            evidence={evidence}
            onAddDescription={onAddDescription}
          />
        }
        properties={
          <PropertiesPanel
            issueKey={issueKey}
            issue={issue}
            project={project}
            states={states}
            canEdit={canEdit}
            onDirtyChange={onPropertyDirtyChange}
            onNotice={setNotice}
            evidenceCount={
              evidence.status === "ready" ? evidence.entries.length : undefined
            }
          />
        }
      />
    </div>
  );
}
