import { DocumentsPanel } from "./DocumentsPanel.tsx";
import { RelationsPanel } from "./RelationsPanel.tsx";
import { SubIssuesPanel } from "./SubIssuesPanel.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

interface IssueConnectionsProps {
  readonly issue: IssueDetail;
  readonly canEdit: boolean;
}

/** What an issue is connected to: its documents, sub-issues and relations. */
export function IssueConnections({ issue, canEdit }: IssueConnectionsProps) {
  return (
    <>
      <DocumentsPanel key={issue.id} issue={issue} />
      <SubIssuesPanel issue={issue} canEdit={canEdit} />
      <RelationsPanel issue={issue} />
    </>
  );
}
